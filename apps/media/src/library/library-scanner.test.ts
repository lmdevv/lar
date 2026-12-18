import { NodeServices } from "@effect/platform-node";
import { assert, describe, layer } from "@effect/vitest";
import { Context, Effect, FileSystem, Layer, Path } from "effect";

import { LibraryId } from "@lar-media/contracts/ids";
import { matchKeyOf } from "../core/catalog-records.ts";
import * as MediaTools from "../media/media-tools.ts";
import * as MetadataPlugin from "../metadata/metadata-plugin.ts";
import * as Omdb from "../metadata/omdb.ts";
import * as MetadataResolver from "../metadata/title-metadata.ts";
import { ffmpegAvailable } from "../testing/fixture-library.ts";
import { copyBytes } from "../testing/byte-copies.ts";
import * as FixtureWorkspace from "../testing/fixture-workspace.ts";
import { scannerLayer, scanned } from "../testing/memory-scanner.ts";
import { testConfigLayer } from "../testing/test-config.ts";
import * as LibraryScanner from "./library-scanner.ts";
import * as LibrarySink from "./library-sink.ts";
import { ScanActivity } from "./scan-activity.ts";
import * as MemoryLibrary from "./memory-library.ts";

const hasFfmpeg = await ffmpegAvailable();

describe.skipIf(!hasFfmpeg)("LibraryScanner", () => {
  layer(scannerLayer, { excludeTestServices: true, timeout: "60 seconds" })((it) => {
    it.effect("signals activity through empty folders and unchanged files", () =>
      Effect.gen(function* () {
        const { root, library } = yield* FixtureWorkspace.Service;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const scanner = yield* LibraryScanner.Service;
        const folder = path.join(root, "empty-tree");

        yield* fs.makeDirectory(path.join(folder, "one", "two"), { recursive: true });

        const request = {
          libraryId: LibraryId.make("empty"),
          root: folder,
          mode: "incremental",
        } as const;

        let reads = 0;

        const tracked = scanner.scan(request).pipe(
          Effect.provideService(ScanActivity, () => {
            reads += 1;
          }),
        );

        yield* tracked;
        // Each of the three folders resolves and lists successfully.
        assert.isAtLeast(reads, 6);
        const walkReads = reads;

        yield* copyBytes(
          path.join(library.moviesRoot, library.messyMovie),
          path.join(folder, "film.mkv"),
        );
        yield* scanner.scan(request);
        reads = 0;
        assert.strictEqual((yield* tracked).unchanged, 1);
        assert.isAbove(reads, walkReads);
      }),
    );

    it.effect("scans movies with probes, NFO metadata, artwork, and sidecar subtitles", () =>
      Effect.gen(function* () {
        const { library } = yield* FixtureWorkspace.Service;
        const scanner = yield* LibraryScanner.Service;
        const libraryId = LibraryId.make("movies");

        const summary = yield* scanner.scan({
          libraryId,
          root: library.moviesRoot,
          mode: "incremental",
        });

        assert.deepStrictEqual([summary.discovered, summary.processed, summary.failed], [4, 4, 0]);
        const files = yield* scanned(libraryId);
        const direct = files.get(library.directMovie)?.record;

        assert.strictEqual(direct?.probe.container, "mp4");
        assert.strictEqual(direct?.probe.video?.codec, "h264");
        assert.strictEqual(direct?.probe.audio[0]?.codec, "aac");
        assert.strictEqual(direct?.title?.title, "Big Buck Fixture");
        assert.strictEqual(direct?.title?.plot, "A rabbit & a test pattern.");
        assert.deepStrictEqual(direct?.title?.genres, ["Animation", "Comedy"]);
        assert.deepStrictEqual(direct?.title?.ids, {
          tmdb: "10378",
          imdb: "tt1254207",
          tvdb: undefined,
        });
        assert.deepStrictEqual(direct?.title?.poster, {
          _tag: "Local",
          path: "Big Buck Fixture (2008)/poster.jpg",
        });
        assert.deepStrictEqual(direct?.title?.backdrop, {
          _tag: "Local",
          path: "Big Buck Fixture (2008)/fanart.jpg",
        });
        assert.deepStrictEqual(direct?.title?.sources, ["name", "nfo"]);

        const remux = files.get(library.remuxMovie)?.record;

        assert.strictEqual(remux?.probe.container, "mkv");
        assert.deepStrictEqual(
          remux?.probe.audio.map((track) => [track.codec, track.language, track.default]),
          [
            ["ac3", "eng", true],
            ["eac3", "fre", false],
          ],
        );
        assert.deepStrictEqual(
          remux?.probe.subtitles.map((track) => [track.codec, track.kind]),
          [["subrip", "text"]],
        );
        assert.deepStrictEqual(
          remux?.subtitles.map((subtitle) => [subtitle.format, subtitle.language, subtitle.forced]),
          [
            ["srt", "eng", false],
            ["ass", "fre", true],
          ],
        );
        assert.deepStrictEqual(remux?.title?.poster, {
          _tag: "Local",
          path: "Remux Fixture (2015)/folder.jpg",
        });

        const hdr = files.get(library.hdrMovie)?.record;

        assert.deepStrictEqual(
          [hdr?.probe.video?.codec, hdr?.probe.video?.bitDepth, hdr?.probe.video?.dynamicRange],
          ["hevc", 10, "hdr10"],
        );

        const messy = files.get(library.messyMovie)?.record;

        assert.deepStrictEqual(
          [messy?.title?.title, messy?.title?.year, messy?.title?.poster],
          ["Messy Release Name", 2012, undefined],
        );

        const progress = yield* (yield* MemoryLibrary.Service).progress(libraryId);

        assert.deepStrictEqual(
          progress.map((report) => report.phase),
          ["walking", "processing", "processing", "reconciling", "done"],
        );
      }),
    );

    it.effect("scans a show with seasons, specials, multi-episode files, and episode NFO", () =>
      Effect.gen(function* () {
        const { library } = yield* FixtureWorkspace.Service;
        const scanner = yield* LibraryScanner.Service;
        const libraryId = LibraryId.make("shows");

        const summary = yield* scanner.scan({
          libraryId,
          root: library.showsRoot,
          mode: "incremental",
        });

        assert.strictEqual(summary.processed, library.episodes.length);
        const files = yield* scanned(libraryId);
        const record = (index: number) => files.get(library.episodes[index] ?? "")?.record;

        assert.strictEqual(record(0)?.title?.title, "Fixture Show");
        assert.strictEqual(record(0)?.title?.plot, "A show made of <colour bars>.");
        assert.deepStrictEqual(record(0)?.title?.poster, {
          _tag: "Local",
          path: "Fixture Show (2021)/poster.png",
        });
        assert.strictEqual(record(0)?.episode?.title, "Pilot (Local)");
        assert.strictEqual(record(0)?.episode?.airDate, "2021-01-01");
        assert.deepStrictEqual(record(0)?.episode?.still, {
          _tag: "Local",
          path: "Fixture Show (2021)/Season 01/Fixture Show - S01E01 - Pilot-thumb.jpg",
        });
        assert.deepStrictEqual(record(0)?.episode?.seasonPoster, {
          _tag: "Local",
          path: "Fixture Show (2021)/season01-poster.jpg",
        });
        assert.deepStrictEqual(record(2)?.episode?.episodes, [3, 4]);
        assert.strictEqual(record(3)?.episode?.title, "Return");
        assert.deepStrictEqual(record(3)?.episode?.seasonPoster, {
          _tag: "Local",
          path: "Fixture Show (2021)/Season 02/folder.jpg",
        });
        assert.deepStrictEqual(
          [record(4)?.episode?.season, record(4)?.episode?.episodes],
          [2, [2]],
        );
        assert.deepStrictEqual(
          [record(5)?.episode?.season, record(5)?.episode?.title],
          [0, "Special"],
        );
      }),
    );

    it.effect("skips unchanged files, rescans changed ones, and marks deleted ones missing", () =>
      Effect.gen(function* () {
        const { library, copy } = yield* FixtureWorkspace.Service;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const target = yield* copy;
        const scanner = yield* LibraryScanner.Service;
        const libraryId = LibraryId.make("incremental");
        const request = { libraryId, root: target.movies, mode: "incremental" } as const;

        yield* scanner.scan(request);
        const again = yield* scanner.scan(request);

        assert.deepStrictEqual([again.unchanged, again.processed, again.missing], [4, 0, 0]);

        yield* fs.utimes(
          path.join(target.movies, library.messyMovie),
          new Date(),
          new Date(2001, 1, 1),
        );
        yield* fs.remove(path.join(target.movies, library.hdrMovie));
        const changed = yield* scanner.scan(request);

        assert.deepStrictEqual([changed.unchanged, changed.processed, changed.missing], [2, 1, 1]);
        const files = yield* scanned(libraryId);

        assert.isTrue(files.get(library.hdrMovie)?.missing);
        assert.isFalse(files.get(library.messyMovie)?.missing);

        const full = yield* scanner.scan({ ...request, mode: "full" });

        assert.deepStrictEqual([full.unchanged, full.processed], [0, 3]);
      }),
    );

    it.effect("rescans a file whose NFO, artwork, or subtitles changed", () =>
      Effect.gen(function* () {
        const { library, copy } = yield* FixtureWorkspace.Service;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const target = yield* copy;
        const scanner = yield* LibraryScanner.Service;
        const libraryId = LibraryId.make("sidecars");
        const request = { libraryId, root: target.movies, mode: "incremental" } as const;
        const folder = path.join(target.movies, path.dirname(library.directMovie));

        yield* scanner.scan(request);

        const nfo = path.join(folder, "movie.nfo");
        const text = yield* fs.readFileString(nfo);

        yield* fs.writeFileString(nfo, text.replace("A rabbit &amp; a test pattern.", "Edited."));

        const edited = yield* scanner.scan(request);

        assert.deepStrictEqual([edited.processed, edited.unchanged], [1, 3]);
        assert.strictEqual(
          (yield* scanned(libraryId)).get(library.directMovie)?.record.title?.plot,
          "Edited.",
        );

        const again = yield* scanner.scan(request);

        assert.deepStrictEqual([again.processed, again.unchanged], [0, 4]);

        yield* fs.writeFileString(
          path.join(folder, `${path.basename(library.directMovie, ".mp4")}.de.srt`),
          "1\n00:00:01,000 --> 00:00:02,000\nHallo\n",
        );

        const subtitled = yield* scanner.scan(request);

        assert.deepStrictEqual([subtitled.processed, subtitled.unchanged], [1, 3]);

        yield* fs.makeDirectory(path.join(folder, ".actors"));
        yield* copyBytes(
          path.join(folder, "poster.jpg"),
          path.join(folder, ".actors/Big_Buck.jpg"),
        );

        const portrayed = yield* scanner.scan(request);

        assert.deepStrictEqual([portrayed.processed, portrayed.unchanged], [1, 3]);
      }),
    );

    it.effect("rescans only the films a companion in a shared folder belongs to", () =>
      Effect.gen(function* () {
        const { library, copy } = yield* FixtureWorkspace.Service;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const target = yield* copy;
        const scanner = yield* LibraryScanner.Service;
        const libraryId = LibraryId.make("shared-folder");
        const folder = path.join(target.movies, "Shared");
        const source = path.join(target.movies, library.messyMovie);
        const request = { libraryId, root: target.movies, mode: "incremental" } as const;

        yield* fs.makeDirectory(folder);

        for (const film of ["Alpha (2001)", "Alpha (2001)-Beta (2002)", "Gamma (2003)"]) {
          yield* copyBytes(source, path.join(folder, `${film}.mkv`));
        }

        yield* scanner.scan(request);

        const rescanned = Effect.fn(function* (companion: string) {
          yield* fs.writeFileString(path.join(folder, companion), "1\n");
          const summary = yield* scanner.scan(request);

          return summary.processed;
        });

        assert.strictEqual(yield* rescanned("Gamma (2003).en.srt"), 1);
        assert.strictEqual(yield* rescanned("Alpha (2001)-Beta (2002).en.srt"), 2);
        assert.strictEqual(yield* rescanned("folder.jpg"), 3);
      }),
    );

    it.effect("treats a folder of one movie's editions as that movie's own folder", () =>
      Effect.gen(function* () {
        const { library, copy } = yield* FixtureWorkspace.Service;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const target = yield* copy;
        const scanner = yield* LibraryScanner.Service;
        const libraryId = LibraryId.make("editions");
        const folder = "Edition Fixture (2001)";
        const source = path.join(target.movies, library.directMovie);

        yield* fs.makeDirectory(path.join(target.movies, folder));

        for (const edition of ["Theatrical", "Director's Cut"]) {
          yield* copyBytes(
            source,
            path.join(target.movies, folder, `${folder} {edition-${edition}}.mp4`),
          );
        }

        yield* copyBytes(
          path.join(path.dirname(source), "poster.jpg"),
          path.join(target.movies, folder, "poster.jpg"),
        );
        yield* fs.writeFileString(
          path.join(target.movies, folder, "movie.nfo"),
          "<movie><title>Edition Fixture</title><plot>Two cuts, one film.</plot></movie>",
        );

        yield* scanner.scan({ libraryId, root: target.movies, mode: "incremental" });

        const files = yield* scanned(libraryId);

        const editions = [...files.values()].filter((file) =>
          file.record.relativePath.startsWith(`${folder}/`),
        );

        assert.strictEqual(editions.length, 2);

        for (const edition of editions) {
          assert.strictEqual(edition.record.title?.plot, "Two cuts, one film.");
          assert.deepStrictEqual(edition.record.title?.poster, {
            _tag: "Local",
            path: `${folder}/poster.jpg`,
          });
        }

        yield* fs.writeFileString(
          path.join(target.movies, folder, `${folder} {edition-Theatrical}.en.srt`),
          "1\n00:00:01,000 --> 00:00:02,000\nHello\n",
        );

        const subtitled = yield* scanner.scan({
          libraryId,
          root: target.movies,
          mode: "incremental",
        });

        assert.strictEqual(subtitled.processed, 1);

        const anthology = "Anthology (2020)";

        yield* fs.makeDirectory(path.join(target.movies, anthology));

        for (const film of ["Film A (2018)", "Film B (2019)"]) {
          yield* copyBytes(source, path.join(target.movies, anthology, `${film}.mp4`));
        }

        yield* fs.writeFileString(
          path.join(target.movies, anthology, "movie.nfo"),
          "<movie><title>Anthology</title><plot>Not about either film.</plot></movie>",
        );
        yield* scanner.scan({ libraryId, root: target.movies, mode: "incremental" });

        const films = [...(yield* scanned(libraryId)).values()].filter((file) =>
          file.record.relativePath.startsWith(`${anthology}/`),
        );

        assert.deepStrictEqual(
          films.map((file) => file.record.title?.plot),
          [undefined, undefined],
        );
      }),
    );

    it.effect(
      "follows links inside the root, rejects links that escape it, and visits loops once",
      () =>
        Effect.gen(function* () {
          const { library, copy } = yield* FixtureWorkspace.Service;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const target = yield* copy;
          const outside = path.join(target.root, "outside.mkv");

          yield* copyBytes(path.join(target.movies, library.messyMovie), outside);
          yield* fs.symlink(outside, path.join(target.movies, "Escaped (2000).mkv"));
          yield* fs.symlink(
            path.join(target.movies, "Big Buck Fixture (2008)"),
            path.join(target.movies, "Linked"),
          );
          yield* fs.symlink(
            target.movies,
            path.join(target.movies, "Remux Fixture (2015)", "loop"),
          );

          const leakedNfo = path.join(target.root, "leaked.nfo");

          yield* fs.writeFileString(
            leakedNfo,
            "<movie><title>Leaked Title</title><year>2012</year></movie>",
          );

          yield* fs.symlink(
            leakedNfo,
            path.join(target.movies, library.messyMovie.replace(/\.mkv$/u, ".nfo")),
          );

          const scanner = yield* LibraryScanner.Service;
          const libraryId = LibraryId.make("links");

          const summary = yield* scanner.scan({
            libraryId,
            root: target.movies,
            mode: "incremental",
          });

          const files = yield* scanned(libraryId);

          assert.strictEqual(summary.rejectedLinks, 2);
          assert.isFalse(files.has("Escaped (2000).mkv"));
          assert.strictEqual(
            files.get(library.messyMovie)?.record.title?.title,
            "Messy Release Name",
          );
          assert.strictEqual(summary.discovered, 4);
        }),
    );

    it.effect(
      "refuses unapproved roots, writes nothing, and keeps known files when a root is unavailable",
      () =>
        Effect.gen(function* () {
          const { copy, root } = yield* FixtureWorkspace.Service;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const target = yield* copy;
          const scanner = yield* LibraryScanner.Service;
          const libraryId = LibraryId.make("unavailable");

          const unapproved = yield* scanner
            .scan({ libraryId, root: path.dirname(root), mode: "incremental" })
            .pipe(Effect.flip);

          assert.instanceOf(unapproved, LibraryScanner.LibraryRootNotApproved);

          const missingRoot = yield* scanner
            .scan({ libraryId, root: path.join(target.root, "unmounted"), mode: "incremental" })
            .pipe(Effect.flip);

          assert.instanceOf(missingRoot, LibraryScanner.LibraryRootUnavailable);
          assert.strictEqual(
            missingRoot instanceof LibraryScanner.LibraryRootUnavailable && missingRoot.reason,
            "missing",
          );

          const before = yield* fs.readDirectory(target.movies, { recursive: true });
          yield* scanner.scan({ libraryId, root: target.movies, mode: "incremental" });
          const after = yield* fs.readDirectory(target.movies, { recursive: true });

          assert.deepStrictEqual(after.toSorted(), before.toSorted());

          yield* fs.remove(target.movies, { recursive: true });
          yield* fs.makeDirectory(target.movies);

          const empty = yield* scanner
            .scan({ libraryId, root: target.movies, mode: "incremental" })
            .pipe(Effect.flip);

          assert.strictEqual(
            empty instanceof LibraryScanner.LibraryRootUnavailable && empty.reason,
            "empty",
          );
          const files = yield* scanned(libraryId);

          assert.strictEqual(files.size, 4);
          assert.isTrue([...files.values()].every((file) => !file.missing));
        }),
    );
  });

  layer(FixtureWorkspace.layer.pipe(Layer.provideMerge(NodeServices.layer)), {
    excludeTestServices: true,
    timeout: "60 seconds",
  })("with transient provider errors", (it) => {
    it.effect("preserves existing provider metadata and match on transient provider failure", () =>
      Effect.gen(function* () {
        const { library, copy } = yield* FixtureWorkspace.Service;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const target = yield* copy;
        const singleDir = path.join(target.root, "transient-tmdb");

        yield* fs.makeDirectory(singleDir, { recursive: true });
        yield* copyBytes(
          path.join(target.movies, library.messyMovie),
          path.join(singleDir, "Fixture Film (2015).mkv"),
        );

        let outage = false;
        let plot = "Codecs collide.";

        const transientPlugin = MetadataPlugin.Service.of({
          manifest: {
            id: "tmdb",
            name: "TMDB",
            version: "1.0.0",
            role: "metadata",
            permissions: { hosts: ["api.themoviedb.org"], paths: [] },
          },
          availability: Effect.succeed({ _tag: "Available" }),
          search: () =>
            outage
              ? Effect.fail(
                  new MetadataPlugin.MetadataRequestFailed({
                    provider: "tmdb",
                    operation: "searchMovie",
                    status: 503,
                    detail: "unexpected status",
                  }),
                )
              : Effect.succeed([
                  {
                    kind: "movie",
                    providerId: "500001",
                    title: "Fixture Film",
                    year: 2015,
                  },
                ]),
          findByExternalId: () => Effect.undefined,
          titleDetails: (_kind, providerId) =>
            outage
              ? Effect.fail(
                  new MetadataPlugin.MetadataRequestFailed({
                    provider: "tmdb",
                    operation: "movieDetails",
                    status: 503,
                    detail: "unexpected status",
                  }),
                )
              : Effect.succeed({
                  provider: "tmdb",
                  kind: "movie",
                  providerId,
                  ids: { tmdb: providerId, imdb: "tt5000001", tvdb: undefined },
                  title: "Fixture Film",
                  year: 2015,
                  plot,
                  genres: ["Action"],
                  studios: [],
                  countries: [],
                  tags: [],
                  recommendations: [],
                  credits: [],
                  images: {},
                }),
          seasonDetails: () =>
            Effect.fail(
              new MetadataPlugin.MetadataRequestFailed({
                provider: "tmdb",
                operation: "seasonDetails",
                status: 404,
                detail: "unexpected status",
              }),
            ),
          episodeDetails: () =>
            Effect.fail(
              new MetadataPlugin.MetadataRequestFailed({
                provider: "tmdb",
                operation: "episodeDetails",
                status: 404,
                detail: "unexpected status",
              }),
            ),
          collectionDetails: () =>
            Effect.fail(
              new MetadataPlugin.MetadataRequestFailed({
                provider: "tmdb",
                operation: "collectionDetails",
                status: 404,
                detail: "unexpected status",
              }),
            ),
          personDetails: () =>
            Effect.fail(
              new MetadataPlugin.MetadataRequestFailed({
                provider: "tmdb",
                operation: "personDetails",
                status: 404,
                detail: "unexpected status",
              }),
            ),
        });

        const config = testConfigLayer({ LIBRARY_ROOTS: target.root });
        const memory = yield* Layer.build(MemoryLibrary.layer);
        const store = Context.get(memory, MemoryLibrary.Service);
        const sink = Context.get(memory, LibrarySink.Service);

        const buildScanner = () =>
          Layer.build(
            LibraryScanner.layer.pipe(
              Layer.provide(Layer.succeed(LibrarySink.Service, sink)),
              Layer.provide(MetadataResolver.layer),
              Layer.provide(Layer.succeed(MetadataPlugin.Service, transientPlugin)),
              Layer.provide(
                Layer.succeed(
                  Omdb.Service,
                  Omdb.Service.of({ available: false, ratings: () => Effect.succeed({}) }),
                ),
              ),
              Layer.provide(MediaTools.layer),
              Layer.provide(config),
            ),
          ).pipe(Effect.map((built) => Context.get(built, LibraryScanner.Service)));

        const libraryId = LibraryId.make("transient-tmdb");

        const initialScanner = yield* buildScanner();

        const initial = yield* initialScanner.scan({
          libraryId,
          root: singleDir,
          mode: "incremental",
        });

        assert.deepStrictEqual([initial.processed, initial.failed], [1, 0]);

        const matched = (yield* store.files(libraryId))[0];

        assert.strictEqual(matched?.record.title?.ids.tmdb, "500001");
        assert.strictEqual(matched?.record.title?.plot, "Codecs collide.");
        assert.deepStrictEqual(matched?.record.title?.sources, ["name", "provider"]);

        // A fresh resolver simulates a later scan after the in-memory lookup cache expires;
        // the outage scan and recovery scan share it to prove failures are never cached.
        const laterScanner = yield* buildScanner();

        outage = true;

        const duringOutage = yield* laterScanner.scan({
          libraryId,
          root: singleDir,
          mode: "full",
        });

        assert.deepStrictEqual(
          [duringOutage.processed, duringOutage.failed, duringOutage.missing],
          [0, 1, 0],
        );

        const preserved = (yield* store.files(libraryId))[0];

        assert.isDefined(preserved);
        assert.isFalse(preserved.missing);
        assert.strictEqual(preserved.record.title?.ids.tmdb, "500001");
        assert.strictEqual(preserved.record.title?.plot, "Codecs collide.");
        assert.deepStrictEqual(preserved.record.title?.sources, ["name", "provider"]);

        outage = false;
        plot = "Codecs collide again.";

        const recovered = yield* laterScanner.scan({
          libraryId,
          root: singleDir,
          mode: "full",
        });

        assert.deepStrictEqual([recovered.processed, recovered.failed], [1, 0]);

        const updated = (yield* store.files(libraryId))[0];

        assert.strictEqual(updated?.record.title?.ids.tmdb, "500001");
        assert.strictEqual(updated?.record.title?.plot, "Codecs collide again.");
      }),
    );

    it.effect(
      "preserves stored episode and season metadata and credits when season details fail with 503",
      () =>
        Effect.gen(function* () {
          const { library, copy } = yield* FixtureWorkspace.Service;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const target = yield* copy;
          const showRoot = path.join(target.root, "transient-season");
          const episodeFolder = path.join(showRoot, "Fixture Show (2021)", "Season 01");

          yield* fs.makeDirectory(episodeFolder, { recursive: true });
          yield* copyBytes(
            path.join(target.movies, library.messyMovie),
            path.join(episodeFolder, "Fixture Show - S01E01 - Pilot.mkv"),
          );

          let seasonOutage = false;

          const plugin = MetadataPlugin.Service.of({
            manifest: {
              id: "tmdb",
              name: "TMDB",
              version: "1.0.0",
              role: "metadata",
              permissions: { hosts: ["api.themoviedb.org"], paths: [] },
            },
            availability: Effect.succeed({ _tag: "Available" }),
            search: () =>
              Effect.succeed([
                {
                  kind: "show",
                  providerId: "99999",
                  title: "Fixture Show",
                  year: 2021,
                },
              ]),
            findByExternalId: () => Effect.undefined,
            titleDetails: (_kind, providerId) =>
              Effect.succeed({
                provider: "tmdb",
                kind: "show",
                providerId,
                ids: { tmdb: providerId, imdb: "tt9999999", tvdb: "123456" },
                title: "Fixture Show",
                year: 2021,
                plot: "Show plot.",
                genres: ["Drama"],
                studios: [],
                countries: [],
                tags: [],
                recommendations: [],
                credits: [],
                images: {},
              }),
            seasonDetails: () =>
              seasonOutage
                ? Effect.fail(
                    new MetadataPlugin.MetadataRequestFailed({
                      provider: "tmdb",
                      operation: "seasonDetails",
                      status: 503,
                      detail: "unexpected status",
                    }),
                  )
                : Effect.succeed({
                    provider: "tmdb",
                    season: 1,
                    ids: { tmdb: "2001", imdb: undefined, tvdb: undefined },
                    images: { poster: "https://image.tmdb.org/t/p/w500/season-1.jpg" },
                    episodes: [
                      {
                        season: 1,
                        episode: 1,
                        ids: { tmdb: "1001", imdb: undefined, tvdb: undefined },
                        title: "Pilot",
                        plot: "Provider episode plot.",
                        airDate: "2021-01-01",
                        runtimeMinutes: 42,
                        credits: [
                          {
                            personId: "3001",
                            name: "Gus Guest",
                            kind: "guest-star",
                            role: "Visitor",
                            order: 0,
                          },
                        ],
                        images: { still: "https://image.tmdb.org/t/p/w300/s01e01.jpg" },
                      },
                    ],
                  }),
            episodeDetails: () =>
              Effect.fail(
                new MetadataPlugin.MetadataRequestFailed({
                  provider: "tmdb",
                  operation: "episodeDetails",
                  status: 404,
                  detail: "unexpected status",
                }),
              ),
            collectionDetails: () =>
              Effect.fail(
                new MetadataPlugin.MetadataRequestFailed({
                  provider: "tmdb",
                  operation: "collectionDetails",
                  status: 404,
                  detail: "unexpected status",
                }),
              ),
            personDetails: () =>
              Effect.fail(
                new MetadataPlugin.MetadataRequestFailed({
                  provider: "tmdb",
                  operation: "personDetails",
                  status: 404,
                  detail: "unexpected status",
                }),
              ),
          });

          const config = testConfigLayer({ LIBRARY_ROOTS: target.root });
          const memory = yield* Layer.build(MemoryLibrary.layer);
          const store = Context.get(memory, MemoryLibrary.Service);
          const sink = Context.get(memory, LibrarySink.Service);

          const buildScanner = () =>
            Layer.build(
              LibraryScanner.layer.pipe(
                Layer.provide(Layer.succeed(LibrarySink.Service, sink)),
                Layer.provide(MetadataResolver.layer),
                Layer.provide(Layer.succeed(MetadataPlugin.Service, plugin)),
                Layer.provide(
                  Layer.succeed(
                    Omdb.Service,
                    Omdb.Service.of({ available: false, ratings: () => Effect.succeed({}) }),
                  ),
                ),
                Layer.provide(MediaTools.layer),
                Layer.provide(config),
              ),
            ).pipe(Effect.map((built) => Context.get(built, LibraryScanner.Service)));

          const libraryId = LibraryId.make("transient-season");
          const initialScanner = yield* buildScanner();

          const initial = yield* initialScanner.scan({
            libraryId,
            root: showRoot,
            mode: "incremental",
          });

          assert.deepStrictEqual([initial.processed, initial.failed], [1, 0]);

          const initialStored = (yield* store.files(libraryId))[0];

          assert.strictEqual(initialStored?.record.episode?.ids.tmdb, "1001");
          assert.strictEqual(initialStored?.record.episode?.seasonIds.tmdb, "2001");
          assert.strictEqual(initialStored?.record.episode?.plot, "Provider episode plot.");
          assert.deepStrictEqual(
            initialStored?.record.episode?.credits.map((credit) => credit.name),
            ["Gus Guest"],
          );

          // A fresh resolver simulates a later rescan after the in-memory season cache expires.
          const laterScanner = yield* buildScanner();

          seasonOutage = true;

          const duringOutage = yield* laterScanner.scan({
            libraryId,
            root: showRoot,
            mode: "full",
          });

          assert.deepStrictEqual(
            [duringOutage.processed, duringOutage.failed, duringOutage.missing],
            [0, 1, 0],
          );

          const preserved = (yield* store.files(libraryId))[0];

          assert.isDefined(preserved);
          assert.isFalse(preserved.missing);
          assert.strictEqual(preserved.record.episode?.ids.tmdb, "1001");
          assert.strictEqual(preserved.record.episode?.seasonIds.tmdb, "2001");
          assert.strictEqual(preserved.record.episode?.plot, "Provider episode plot.");
          assert.deepStrictEqual(
            preserved.record.episode?.credits.map((credit) => credit.name),
            ["Gus Guest"],
          );

          seasonOutage = false;

          const recovered = yield* laterScanner.scan({
            libraryId,
            root: showRoot,
            mode: "full",
          });

          assert.deepStrictEqual([recovered.processed, recovered.failed], [1, 0]);
        }),
    );

    it.effect(
      "keeps a new root-level episode grouped with its existing show across a TMDB outage",
      () =>
        Effect.gen(function* () {
          const { library, copy } = yield* FixtureWorkspace.Service;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const target = yield* copy;
          const flatRoot = path.join(target.root, "root-level-show");

          yield* fs.makeDirectory(flatRoot, { recursive: true });
          yield* copyBytes(
            path.join(target.movies, library.messyMovie),
            path.join(flatRoot, "Fixture Show (2021) - S01E01.mkv"),
          );

          let outage = false;

          const plugin = MetadataPlugin.Service.of({
            manifest: {
              id: "tmdb",
              name: "TMDB",
              version: "1.0.0",
              role: "metadata",
              permissions: { hosts: ["api.themoviedb.org"], paths: [] },
            },
            availability: Effect.succeed({ _tag: "Available" }),
            search: () =>
              outage
                ? Effect.fail(
                    new MetadataPlugin.MetadataRequestFailed({
                      provider: "tmdb",
                      operation: "searchTv",
                      status: 503,
                      detail: "unexpected status",
                    }),
                  )
                : Effect.succeed([
                    {
                      kind: "show",
                      providerId: "99999",
                      title: "Fixture Show",
                      year: 2021,
                    },
                  ]),
            findByExternalId: () => Effect.undefined,
            titleDetails: (_kind, providerId) =>
              outage
                ? Effect.fail(
                    new MetadataPlugin.MetadataRequestFailed({
                      provider: "tmdb",
                      operation: "tvDetails",
                      status: 503,
                      detail: "unexpected status",
                    }),
                  )
                : Effect.succeed({
                    provider: "tmdb",
                    kind: "show",
                    providerId,
                    ids: { tmdb: providerId, imdb: "tt9999999", tvdb: undefined },
                    title: "Fixture Show",
                    year: 2021,
                    genres: [],
                    studios: [],
                    countries: [],
                    tags: [],
                    recommendations: [],
                    credits: [],
                    images: {},
                  }),
            seasonDetails: () =>
              outage
                ? Effect.fail(
                    new MetadataPlugin.MetadataRequestFailed({
                      provider: "tmdb",
                      operation: "seasonDetails",
                      status: 503,
                      detail: "unexpected status",
                    }),
                  )
                : Effect.succeed({
                    provider: "tmdb",
                    season: 1,
                    ids: { tmdb: "2001", imdb: undefined, tvdb: undefined },
                    images: {},
                    episodes: [
                      {
                        season: 1,
                        episode: 1,
                        ids: { tmdb: "1001", imdb: undefined, tvdb: undefined },
                        title: "Pilot",
                        credits: [],
                        images: {},
                      },
                      {
                        season: 1,
                        episode: 2,
                        ids: { tmdb: "1002", imdb: undefined, tvdb: undefined },
                        title: "Second",
                        credits: [],
                        images: {},
                      },
                    ],
                  }),
            episodeDetails: () =>
              Effect.fail(
                new MetadataPlugin.MetadataRequestFailed({
                  provider: "tmdb",
                  operation: "episodeDetails",
                  status: 404,
                  detail: "unexpected status",
                }),
              ),
            collectionDetails: () =>
              Effect.fail(
                new MetadataPlugin.MetadataRequestFailed({
                  provider: "tmdb",
                  operation: "collectionDetails",
                  status: 404,
                  detail: "unexpected status",
                }),
              ),
            personDetails: () =>
              Effect.fail(
                new MetadataPlugin.MetadataRequestFailed({
                  provider: "tmdb",
                  operation: "personDetails",
                  status: 404,
                  detail: "unexpected status",
                }),
              ),
          });

          const config = testConfigLayer({ LIBRARY_ROOTS: target.root });
          const memory = yield* Layer.build(MemoryLibrary.layer);
          const store = Context.get(memory, MemoryLibrary.Service);
          const sink = Context.get(memory, LibrarySink.Service);

          const buildScanner = () =>
            Layer.build(
              LibraryScanner.layer.pipe(
                Layer.provide(Layer.succeed(LibrarySink.Service, sink)),
                Layer.provide(MetadataResolver.layer),
                Layer.provide(Layer.succeed(MetadataPlugin.Service, plugin)),
                Layer.provide(
                  Layer.succeed(
                    Omdb.Service,
                    Omdb.Service.of({ available: false, ratings: () => Effect.succeed({}) }),
                  ),
                ),
                Layer.provide(MediaTools.layer),
                Layer.provide(config),
              ),
            ).pipe(Effect.map((built) => Context.get(built, LibraryScanner.Service)));

          const libraryId = LibraryId.make("root-level-show");
          const initialScanner = yield* buildScanner();

          const initial = yield* initialScanner.scan({
            libraryId,
            root: flatRoot,
            mode: "incremental",
          });

          assert.deepStrictEqual([initial.processed, initial.failed], [1, 0]);

          yield* copyBytes(
            path.join(target.movies, library.messyMovie),
            path.join(flatRoot, "Fixture Show (2021) - S01E02.mkv"),
          );

          const laterScanner = yield* buildScanner();

          outage = true;

          const duringOutage = yield* laterScanner.scan({
            libraryId,
            root: flatRoot,
            mode: "incremental",
          });

          assert.deepStrictEqual(
            [duringOutage.processed, duringOutage.unchanged, duringOutage.failed],
            [0, 1, 1],
          );

          const filesDuringOutage = yield* store.files(libraryId);

          assert.strictEqual(filesDuringOutage.length, 1);

          outage = false;

          const recovered = yield* laterScanner.scan({
            libraryId,
            root: flatRoot,
            mode: "incremental",
          });

          assert.deepStrictEqual(
            [recovered.processed, recovered.unchanged, recovered.failed],
            [1, 1, 0],
          );

          const files = yield* store.files(libraryId);

          assert.strictEqual(files.length, 2);

          const keys = files.map((file) => {
            assert.isDefined(file.record.title);

            return matchKeyOf(file.record.title);
          });

          assert.deepStrictEqual(keys, ["show:tmdb:99999", "show:tmdb:99999"]);
        }),
    );

    it.effect(
      "retries transient show lookup failures within the same scan instead of caching them",
      () =>
        Effect.gen(function* () {
          const { library, copy } = yield* FixtureWorkspace.Service;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const target = yield* copy;
          const showRoot = path.join(target.root, "retry-show-cache");
          const seasonDir = path.join(showRoot, "Fixture Show (2021)", "Season 01");

          yield* fs.makeDirectory(seasonDir, { recursive: true });

          // Exceeds PROBE_CONCURRENCY (8) so later episodes enter showCache after the first lookup fails.
          for (let episode = 1; episode <= 10; episode += 1) {
            const label = String(episode).padStart(2, "0");

            yield* copyBytes(
              path.join(target.movies, library.messyMovie),
              path.join(seasonDir, `Fixture Show - S01E${label}.mkv`),
            );
          }

          let searchCalls = 0;

          const plugin = MetadataPlugin.Service.of({
            manifest: {
              id: "tmdb",
              name: "TMDB",
              version: "1.0.0",
              role: "metadata",
              permissions: { hosts: ["api.themoviedb.org"], paths: [] },
            },
            availability: Effect.succeed({ _tag: "Available" }),
            search: () => {
              searchCalls += 1;

              return searchCalls === 1
                ? Effect.fail(
                    new MetadataPlugin.MetadataRequestFailed({
                      provider: "tmdb",
                      operation: "searchTv",
                      status: 503,
                      detail: "unexpected status",
                    }),
                  )
                : Effect.succeed([
                    {
                      kind: "show",
                      providerId: "99999",
                      title: "Fixture Show",
                      year: 2021,
                    },
                  ]);
            },
            findByExternalId: () => Effect.undefined,
            titleDetails: (_kind, providerId) =>
              Effect.succeed({
                provider: "tmdb",
                kind: "show",
                providerId,
                ids: { tmdb: providerId, imdb: "tt9999999", tvdb: undefined },
                title: "Fixture Show",
                year: 2021,
                genres: [],
                studios: [],
                countries: [],
                tags: [],
                recommendations: [],
                credits: [],
                images: {},
              }),
            seasonDetails: () =>
              Effect.succeed({
                provider: "tmdb",
                season: 1,
                ids: { tmdb: "2001", imdb: undefined, tvdb: undefined },
                images: {},
                episodes: Array.from({ length: 10 }, (_, index) => ({
                  season: 1,
                  episode: index + 1,
                  ids: { tmdb: String(1001 + index), imdb: undefined, tvdb: undefined },
                  title: `Episode ${String(index + 1)}`,
                  credits: [],
                  images: {},
                })),
              }),
            episodeDetails: () =>
              Effect.fail(
                new MetadataPlugin.MetadataRequestFailed({
                  provider: "tmdb",
                  operation: "episodeDetails",
                  status: 404,
                  detail: "unexpected status",
                }),
              ),
            collectionDetails: () =>
              Effect.fail(
                new MetadataPlugin.MetadataRequestFailed({
                  provider: "tmdb",
                  operation: "collectionDetails",
                  status: 404,
                  detail: "unexpected status",
                }),
              ),
            personDetails: () =>
              Effect.fail(
                new MetadataPlugin.MetadataRequestFailed({
                  provider: "tmdb",
                  operation: "personDetails",
                  status: 404,
                  detail: "unexpected status",
                }),
              ),
          });

          const config = testConfigLayer({ LIBRARY_ROOTS: target.root });
          const memory = yield* Layer.build(MemoryLibrary.layer);
          const store = Context.get(memory, MemoryLibrary.Service);
          const sink = Context.get(memory, LibrarySink.Service);

          const built = yield* Layer.build(
            LibraryScanner.layer.pipe(
              Layer.provide(Layer.succeed(LibrarySink.Service, sink)),
              Layer.provide(MetadataResolver.layer),
              Layer.provide(Layer.succeed(MetadataPlugin.Service, plugin)),
              Layer.provide(
                Layer.succeed(
                  Omdb.Service,
                  Omdb.Service.of({ available: false, ratings: () => Effect.succeed({}) }),
                ),
              ),
              Layer.provide(MediaTools.layer),
              Layer.provide(config),
            ),
          );

          const scanner = Context.get(built, LibraryScanner.Service);
          const libraryId = LibraryId.make("retry-show-cache");

          const summary = yield* scanner.scan({
            libraryId,
            root: showRoot,
            mode: "incremental",
          });

          assert.strictEqual(summary.processed, 10);
          assert.strictEqual(summary.failed, 0);
          assert.strictEqual(searchCalls, 2);

          const files = yield* store.files(libraryId);

          assert.strictEqual(files.length, 10);

          const matchKeys = files.map((file) => {
            assert.isDefined(file.record.title);

            return matchKeyOf(file.record.title);
          });

          assert.deepStrictEqual(
            matchKeys,
            Array.from({ length: 10 }, () => "show:tmdb:99999"),
          );

          const episodeIds = files
            .map((file) => file.record.episode?.ids.tmdb)
            .toSorted((left, right) => Number(left) - Number(right));

          assert.deepStrictEqual(
            episodeIds,
            Array.from({ length: 10 }, (_, index) => String(1001 + index)),
          );
        }),
    );

    it.effect(
      "reconciles a show across different folders when one folder hits a transient failure and another succeeds",
      () =>
        Effect.gen(function* () {
          const { library, copy } = yield* FixtureWorkspace.Service;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const target = yield* copy;
          const showRoot = path.join(target.root, "cross-folder-reconcile");
          const folderA = path.join(showRoot, "Archive", "Fixture Show (2021)", "Season 01");
          const folderB = path.join(showRoot, "Fixture Show (2021)", "Season 02");

          yield* fs.makeDirectory(folderA, { recursive: true });
          yield* fs.makeDirectory(folderB, { recursive: true });

          yield* copyBytes(
            path.join(target.movies, library.messyMovie),
            path.join(folderA, "Fixture Show - S01E01.mkv"),
          );
          yield* copyBytes(
            path.join(target.movies, library.messyMovie),
            path.join(showRoot, "Fixture Show (2021) - S01E02.mkv"),
          );
          yield* copyBytes(
            path.join(target.movies, library.messyMovie),
            path.join(folderB, "Fixture Show - S02E01.mkv"),
          );

          let searchCalls = 0;

          const plugin = MetadataPlugin.Service.of({
            manifest: {
              id: "tmdb",
              name: "TMDB",
              version: "1.0.0",
              role: "metadata",
              permissions: { hosts: ["api.themoviedb.org"], paths: [] },
            },
            availability: Effect.succeed({ _tag: "Available" }),
            search: () => {
              searchCalls += 1;

              return searchCalls === 1
                ? Effect.fail(
                    new MetadataPlugin.MetadataRequestFailed({
                      provider: "tmdb",
                      operation: "searchTv",
                      status: 503,
                      detail: "unexpected status",
                    }),
                  )
                : Effect.succeed([
                    {
                      kind: "show",
                      providerId: "99999",
                      title: "Fixture Show",
                      year: 2021,
                    },
                  ]);
            },
            findByExternalId: () => Effect.undefined,
            titleDetails: (_kind, providerId) =>
              Effect.succeed({
                provider: "tmdb",
                kind: "show",
                providerId,
                ids: { tmdb: providerId, imdb: "tt9999999", tvdb: undefined },
                title: "Fixture Show",
                year: 2021,
                genres: [],
                studios: [],
                countries: [],
                tags: [],
                recommendations: [],
                credits: [],
                images: {},
              }),
            seasonDetails: (_showId, season) =>
              Effect.succeed({
                provider: "tmdb",
                season,
                ids: { tmdb: String(2000 + season), imdb: undefined, tvdb: undefined },
                images: {},
                episodes:
                  season === 1
                    ? [
                        {
                          season: 1,
                          episode: 1,
                          ids: { tmdb: "1001", imdb: undefined, tvdb: undefined },
                          title: "Pilot",
                          credits: [],
                          images: {},
                        },
                        {
                          season: 1,
                          episode: 2,
                          ids: { tmdb: "1002", imdb: undefined, tvdb: undefined },
                          title: "Second",
                          credits: [],
                          images: {},
                        },
                      ]
                    : [
                        {
                          season: 2,
                          episode: 1,
                          ids: { tmdb: "2001", imdb: undefined, tvdb: undefined },
                          title: "Premiere",
                          credits: [],
                          images: {},
                        },
                      ],
              }),
            episodeDetails: () =>
              Effect.fail(
                new MetadataPlugin.MetadataRequestFailed({
                  provider: "tmdb",
                  operation: "episodeDetails",
                  status: 404,
                  detail: "unexpected status",
                }),
              ),
            collectionDetails: () =>
              Effect.fail(
                new MetadataPlugin.MetadataRequestFailed({
                  provider: "tmdb",
                  operation: "collectionDetails",
                  status: 404,
                  detail: "unexpected status",
                }),
              ),
            personDetails: () =>
              Effect.fail(
                new MetadataPlugin.MetadataRequestFailed({
                  provider: "tmdb",
                  operation: "personDetails",
                  status: 404,
                  detail: "unexpected status",
                }),
              ),
          });

          const config = testConfigLayer({ LIBRARY_ROOTS: target.root });
          const memory = yield* Layer.build(MemoryLibrary.layer);
          const store = Context.get(memory, MemoryLibrary.Service);
          const sink = Context.get(memory, LibrarySink.Service);

          const built = yield* Layer.build(
            LibraryScanner.layer.pipe(
              Layer.provide(Layer.succeed(LibrarySink.Service, sink)),
              Layer.provide(MetadataResolver.layer),
              Layer.provide(Layer.succeed(MetadataPlugin.Service, plugin)),
              Layer.provide(
                Layer.succeed(
                  Omdb.Service,
                  Omdb.Service.of({ available: false, ratings: () => Effect.succeed({}) }),
                ),
              ),
              Layer.provide(MediaTools.layer),
              Layer.provide(config),
            ),
          );

          const scanner = Context.get(built, LibraryScanner.Service);
          const libraryId = LibraryId.make("cross-folder-reconcile");

          const summary = yield* scanner.scan({
            libraryId,
            root: showRoot,
            mode: "incremental",
          });

          assert.strictEqual(summary.processed, 3);
          assert.strictEqual(summary.failed, 0);
          assert.isAtLeast(searchCalls, 2);

          const files = yield* store.files(libraryId);

          assert.strictEqual(files.length, 3);

          const matchKeys = files.map((file) => {
            assert.isDefined(file.record.title);

            return matchKeyOf(file.record.title);
          });

          assert.deepStrictEqual(matchKeys, [
            "show:tmdb:99999",
            "show:tmdb:99999",
            "show:tmdb:99999",
          ]);

          const episodeIds = files
            .map((file) => file.record.episode?.ids.tmdb)
            .toSorted((left, right) => Number(left) - Number(right));

          assert.deepStrictEqual(episodeIds, ["1001", "1002", "2001"]);
        }),
    );

    it.effect(
      "does not merge a deferred show whose tvshow.nfo TMDB ID conflicts with a same-named resolved show",
      () =>
        Effect.gen(function* () {
          const { library, copy } = yield* FixtureWorkspace.Service;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const target = yield* copy;
          const showRoot = path.join(target.root, "nfo-id-conflict");
          const showDirA = path.join(showRoot, "Archive", "Fixture Show (2021)");
          const seasonDirA = path.join(showDirA, "Season 01");
          const seasonDirB = path.join(showRoot, "Fixture Show (2021)", "Season 01");

          yield* fs.makeDirectory(seasonDirA, { recursive: true });
          yield* fs.makeDirectory(seasonDirB, { recursive: true });

          yield* fs.writeFileString(
            path.join(showDirA, "tvshow.nfo"),
            '<tvshow><uniqueid type="tmdb">11111</uniqueid></tvshow>\n',
          );
          yield* copyBytes(
            path.join(target.movies, library.messyMovie),
            path.join(seasonDirA, "Fixture Show - S01E01.mkv"),
          );
          yield* copyBytes(
            path.join(target.movies, library.messyMovie),
            path.join(seasonDirB, "Fixture Show - S01E01.mkv"),
          );

          const plugin = MetadataPlugin.Service.of({
            manifest: {
              id: "tmdb",
              name: "TMDB",
              version: "1.0.0",
              role: "metadata",
              permissions: { hosts: ["api.themoviedb.org"], paths: [] },
            },
            availability: Effect.succeed({ _tag: "Available" }),
            search: () =>
              Effect.succeed([
                {
                  kind: "show",
                  providerId: "99999",
                  title: "Fixture Show",
                  year: 2021,
                },
              ]),
            findByExternalId: () => Effect.undefined,
            titleDetails: (_kind, providerId) =>
              providerId === "11111"
                ? Effect.fail(
                    new MetadataPlugin.MetadataRequestFailed({
                      provider: "tmdb",
                      operation: "tvDetails",
                      status: 503,
                      detail: "unexpected status",
                    }),
                  )
                : Effect.succeed({
                    provider: "tmdb",
                    kind: "show",
                    providerId,
                    ids: { tmdb: providerId, imdb: "tt9999999", tvdb: undefined },
                    title: "Fixture Show",
                    year: 2021,
                    genres: [],
                    studios: [],
                    countries: [],
                    tags: [],
                    recommendations: [],
                    credits: [],
                    images: {},
                  }),
            seasonDetails: (_showId, season) =>
              Effect.succeed({
                provider: "tmdb",
                season,
                ids: { tmdb: "2001", imdb: undefined, tvdb: undefined },
                images: {},
                episodes: [
                  {
                    season: 1,
                    episode: 1,
                    ids: { tmdb: "1001", imdb: undefined, tvdb: undefined },
                    title: "Pilot",
                    credits: [],
                    images: {},
                  },
                ],
              }),
            episodeDetails: () =>
              Effect.fail(
                new MetadataPlugin.MetadataRequestFailed({
                  provider: "tmdb",
                  operation: "episodeDetails",
                  status: 404,
                  detail: "unexpected status",
                }),
              ),
            collectionDetails: () =>
              Effect.fail(
                new MetadataPlugin.MetadataRequestFailed({
                  provider: "tmdb",
                  operation: "collectionDetails",
                  status: 404,
                  detail: "unexpected status",
                }),
              ),
            personDetails: () =>
              Effect.fail(
                new MetadataPlugin.MetadataRequestFailed({
                  provider: "tmdb",
                  operation: "personDetails",
                  status: 404,
                  detail: "unexpected status",
                }),
              ),
          });

          const config = testConfigLayer({ LIBRARY_ROOTS: target.root });
          const memory = yield* Layer.build(MemoryLibrary.layer);
          const store = Context.get(memory, MemoryLibrary.Service);
          const sink = Context.get(memory, LibrarySink.Service);

          const built = yield* Layer.build(
            LibraryScanner.layer.pipe(
              Layer.provide(Layer.succeed(LibrarySink.Service, sink)),
              Layer.provide(MetadataResolver.layer),
              Layer.provide(Layer.succeed(MetadataPlugin.Service, plugin)),
              Layer.provide(
                Layer.succeed(
                  Omdb.Service,
                  Omdb.Service.of({ available: false, ratings: () => Effect.succeed({}) }),
                ),
              ),
              Layer.provide(MediaTools.layer),
              Layer.provide(config),
            ),
          );

          const scanner = Context.get(built, LibraryScanner.Service);
          const libraryId = LibraryId.make("nfo-id-conflict");

          const summary = yield* scanner.scan({
            libraryId,
            root: showRoot,
            mode: "incremental",
          });

          assert.deepStrictEqual([summary.processed, summary.failed], [2, 0]);

          const files = yield* store.files(libraryId);

          assert.strictEqual(files.length, 2);

          const nfoShow = files.find((file) => file.record.relativePath.startsWith("Archive/"));

          const resolvedShow = files.find(
            (file) => !file.record.relativePath.startsWith("Archive/"),
          );

          assert.isDefined(nfoShow?.record.title);
          assert.isDefined(resolvedShow?.record.title);
          assert.strictEqual(nfoShow.record.title.ids.tmdb, "11111");
          assert.strictEqual(matchKeyOf(nfoShow.record.title), "show:tmdb:11111");
          assert.strictEqual(resolvedShow.record.title.ids.tmdb, "99999");
          assert.strictEqual(matchKeyOf(resolvedShow.record.title), "show:tmdb:99999");
          assert.notStrictEqual(
            matchKeyOf(nfoShow.record.title),
            matchKeyOf(resolvedShow.record.title),
          );
        }),
    );

    it.effect(
      "does not merge distinct non-Latin shows when one lookup fails with 503 and another succeeds",
      () =>
        Effect.gen(function* () {
          const { library, copy } = yield* FixtureWorkspace.Service;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const target = yield* copy;
          const showRoot = path.join(target.root, "non-latin-reconcile");
          const aibouSeasonDir = path.join(showRoot, "相棒", "Season 01");
          const aotSeasonDir = path.join(showRoot, "進撃の巨人", "Season 01");

          yield* fs.makeDirectory(aibouSeasonDir, { recursive: true });
          yield* fs.makeDirectory(aotSeasonDir, { recursive: true });

          yield* copyBytes(
            path.join(target.movies, library.messyMovie),
            path.join(aibouSeasonDir, "相棒 - S01E01.mkv"),
          );
          yield* copyBytes(
            path.join(target.movies, library.messyMovie),
            path.join(aotSeasonDir, "進撃の巨人 - S01E01.mkv"),
          );

          const plugin = MetadataPlugin.Service.of({
            manifest: {
              id: "tmdb",
              name: "TMDB",
              version: "1.0.0",
              role: "metadata",
              permissions: { hosts: ["api.themoviedb.org"], paths: [] },
            },
            availability: Effect.succeed({ _tag: "Available" }),
            search: (query) =>
              query.title === "相棒"
                ? Effect.fail(
                    new MetadataPlugin.MetadataRequestFailed({
                      provider: "tmdb",
                      operation: "searchTv",
                      status: 503,
                      detail: "unexpected status",
                    }),
                  )
                : Effect.succeed([
                    {
                      kind: "show",
                      providerId: "1429",
                      title: "進撃の巨人",
                      year: 2013,
                    },
                  ]),
            findByExternalId: () => Effect.undefined,
            titleDetails: (_kind, providerId) =>
              Effect.succeed({
                provider: "tmdb",
                kind: "show",
                providerId,
                ids: { tmdb: providerId, imdb: "tt2560140", tvdb: undefined },
                title: "進撃の巨人",
                year: 2013,
                genres: [],
                studios: [],
                countries: [],
                tags: [],
                recommendations: [],
                credits: [],
                images: {},
              }),
            seasonDetails: (_showId, season) =>
              Effect.succeed({
                provider: "tmdb",
                season,
                ids: { tmdb: "3001", imdb: undefined, tvdb: undefined },
                images: {},
                episodes: [
                  {
                    season: 1,
                    episode: 1,
                    ids: { tmdb: "4001", imdb: undefined, tvdb: undefined },
                    title: "二千年後の君へ",
                    credits: [],
                    images: {},
                  },
                ],
              }),
            episodeDetails: () =>
              Effect.fail(
                new MetadataPlugin.MetadataRequestFailed({
                  provider: "tmdb",
                  operation: "episodeDetails",
                  status: 404,
                  detail: "unexpected status",
                }),
              ),
            collectionDetails: () =>
              Effect.fail(
                new MetadataPlugin.MetadataRequestFailed({
                  provider: "tmdb",
                  operation: "collectionDetails",
                  status: 404,
                  detail: "unexpected status",
                }),
              ),
            personDetails: () =>
              Effect.fail(
                new MetadataPlugin.MetadataRequestFailed({
                  provider: "tmdb",
                  operation: "personDetails",
                  status: 404,
                  detail: "unexpected status",
                }),
              ),
          });

          const config = testConfigLayer({ LIBRARY_ROOTS: target.root });
          const memory = yield* Layer.build(MemoryLibrary.layer);
          const store = Context.get(memory, MemoryLibrary.Service);
          const sink = Context.get(memory, LibrarySink.Service);

          const built = yield* Layer.build(
            LibraryScanner.layer.pipe(
              Layer.provide(Layer.succeed(LibrarySink.Service, sink)),
              Layer.provide(MetadataResolver.layer),
              Layer.provide(Layer.succeed(MetadataPlugin.Service, plugin)),
              Layer.provide(
                Layer.succeed(
                  Omdb.Service,
                  Omdb.Service.of({ available: false, ratings: () => Effect.succeed({}) }),
                ),
              ),
              Layer.provide(MediaTools.layer),
              Layer.provide(config),
            ),
          );

          const scanner = Context.get(built, LibraryScanner.Service);
          const libraryId = LibraryId.make("non-latin-reconcile");

          const summary = yield* scanner.scan({
            libraryId,
            root: showRoot,
            mode: "incremental",
          });

          assert.deepStrictEqual([summary.processed, summary.failed], [2, 0]);

          const files = yield* store.files(libraryId);

          assert.strictEqual(files.length, 2);

          const aibou = files.find((file) => file.record.relativePath.startsWith("相棒/"));
          const aot = files.find((file) => file.record.relativePath.startsWith("進撃の巨人/"));

          assert.isDefined(aibou?.record.title);
          assert.isDefined(aot?.record.title);
          assert.strictEqual(aibou.record.title.title, "相棒");
          assert.isUndefined(aibou.record.title.ids.tmdb);
          assert.strictEqual(aot.record.title.title, "進撃の巨人");
          assert.strictEqual(aot.record.title.ids.tmdb, "1429");
          assert.strictEqual(matchKeyOf(aot.record.title), "show:tmdb:1429");
          assert.notStrictEqual(matchKeyOf(aibou.record.title), matchKeyOf(aot.record.title));
        }),
    );

    it.effect(
      "indexes brand-new episodes with local fallback metadata when season details fail with 503",
      () =>
        Effect.gen(function* () {
          const { library, copy } = yield* FixtureWorkspace.Service;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const target = yield* copy;
          const showRoot = path.join(target.root, "brand-new-season-outage");
          const seasonDir = path.join(showRoot, "Fixture Show (2021)", "Season 01");

          yield* fs.makeDirectory(seasonDir, { recursive: true });
          yield* copyBytes(
            path.join(target.movies, library.messyMovie),
            path.join(seasonDir, "Fixture Show - S01E01 - Pilot.mkv"),
          );

          const plugin = MetadataPlugin.Service.of({
            manifest: {
              id: "tmdb",
              name: "TMDB",
              version: "1.0.0",
              role: "metadata",
              permissions: { hosts: ["api.themoviedb.org"], paths: [] },
            },
            availability: Effect.succeed({ _tag: "Available" }),
            search: () =>
              Effect.succeed([
                {
                  kind: "show",
                  providerId: "99999",
                  title: "Fixture Show",
                  year: 2021,
                },
              ]),
            findByExternalId: () => Effect.undefined,
            titleDetails: (_kind, providerId) =>
              Effect.succeed({
                provider: "tmdb",
                kind: "show",
                providerId,
                ids: { tmdb: providerId, imdb: "tt9999999", tvdb: undefined },
                title: "Fixture Show",
                year: 2021,
                genres: ["Drama"],
                studios: [],
                countries: [],
                tags: [],
                recommendations: [],
                credits: [],
                images: {},
              }),
            seasonDetails: () =>
              Effect.fail(
                new MetadataPlugin.MetadataRequestFailed({
                  provider: "tmdb",
                  operation: "seasonDetails",
                  status: 503,
                  detail: "unexpected status",
                }),
              ),
            episodeDetails: () =>
              Effect.fail(
                new MetadataPlugin.MetadataRequestFailed({
                  provider: "tmdb",
                  operation: "episodeDetails",
                  status: 404,
                  detail: "unexpected status",
                }),
              ),
            collectionDetails: () =>
              Effect.fail(
                new MetadataPlugin.MetadataRequestFailed({
                  provider: "tmdb",
                  operation: "collectionDetails",
                  status: 404,
                  detail: "unexpected status",
                }),
              ),
            personDetails: () =>
              Effect.fail(
                new MetadataPlugin.MetadataRequestFailed({
                  provider: "tmdb",
                  operation: "personDetails",
                  status: 404,
                  detail: "unexpected status",
                }),
              ),
          });

          const config = testConfigLayer({ LIBRARY_ROOTS: target.root });
          const memory = yield* Layer.build(MemoryLibrary.layer);
          const store = Context.get(memory, MemoryLibrary.Service);
          const sink = Context.get(memory, LibrarySink.Service);

          const built = yield* Layer.build(
            LibraryScanner.layer.pipe(
              Layer.provide(Layer.succeed(LibrarySink.Service, sink)),
              Layer.provide(MetadataResolver.layer),
              Layer.provide(Layer.succeed(MetadataPlugin.Service, plugin)),
              Layer.provide(
                Layer.succeed(
                  Omdb.Service,
                  Omdb.Service.of({ available: false, ratings: () => Effect.succeed({}) }),
                ),
              ),
              Layer.provide(MediaTools.layer),
              Layer.provide(config),
            ),
          );

          const scanner = Context.get(built, LibraryScanner.Service);
          const libraryId = LibraryId.make("brand-new-season-outage");

          const summary = yield* scanner.scan({
            libraryId,
            root: showRoot,
            mode: "incremental",
          });

          assert.deepStrictEqual([summary.processed, summary.failed], [1, 0]);

          const files = yield* store.files(libraryId);

          assert.strictEqual(files.length, 1);

          const indexed = files[0];

          assert.isDefined(indexed);
          assert.isDefined(indexed.record.title);
          assert.strictEqual(matchKeyOf(indexed.record.title), "show:tmdb:99999");
          assert.strictEqual(indexed.record.episode?.season, 1);
          assert.deepStrictEqual(indexed.record.episode?.episodes, [1]);
          assert.strictEqual(indexed.record.episode?.title, "Pilot");
          assert.isTrue(indexed.record.episode?.preserveExistingMetadata);
        }),
    );

    it.effect(
      "preserves stored episode/season IDs and credits for returning and multi-root files during a season 503 failure",
      () =>
        Effect.gen(function* () {
          const { library, copy } = yield* FixtureWorkspace.Service;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const target = yield* copy;
          const rootA = path.join(target.root, "multi-root-a");
          const rootB = path.join(target.root, "multi-root-b");
          const seasonDirA = path.join(rootA, "Fixture Show (2021)", "Season 01");
          const seasonDirB = path.join(rootB, "Fixture Show (2021)", "Season 01");
          const episodePathA = path.join(seasonDirA, "Fixture Show - S01E01 - Pilot.mkv");
          const anchorMovieA = path.join(rootA, "Anchor Film (2020).mkv");

          const episodeCopyPathB = path.join(
            seasonDirB,
            "Fixture Show - S01E01 - Alternate Title.mkv",
          );

          const episodePathB = path.join(seasonDirB, "Fixture Show - S01E02 - Second.mkv");

          yield* fs.makeDirectory(seasonDirA, { recursive: true });
          yield* fs.makeDirectory(seasonDirB, { recursive: true });
          yield* copyBytes(path.join(target.movies, library.messyMovie), episodePathA);
          yield* copyBytes(path.join(target.movies, library.messyMovie), anchorMovieA);
          yield* copyBytes(path.join(target.movies, library.messyMovie), episodeCopyPathB);
          yield* copyBytes(path.join(target.movies, library.messyMovie), episodePathB);

          let seasonOutage = false;

          const plugin = MetadataPlugin.Service.of({
            manifest: {
              id: "tmdb",
              name: "TMDB",
              version: "1.0.0",
              role: "metadata",
              permissions: { hosts: ["api.themoviedb.org"], paths: [] },
            },
            availability: Effect.succeed({ _tag: "Available" }),
            search: (query) =>
              query.kind === "show"
                ? Effect.succeed([
                    {
                      kind: "show",
                      providerId: "99999",
                      title: "Fixture Show",
                      year: 2021,
                    },
                  ])
                : Effect.succeed([]),
            findByExternalId: () => Effect.undefined,
            titleDetails: (_kind, providerId) =>
              Effect.succeed({
                provider: "tmdb",
                kind: "show",
                providerId,
                ids: { tmdb: providerId, imdb: "tt9999999", tvdb: "123456" },
                title: "Fixture Show",
                year: 2021,
                plot: "Show plot.",
                genres: ["Drama"],
                studios: [],
                countries: [],
                tags: [],
                recommendations: [],
                credits: [],
                images: {},
              }),
            seasonDetails: () =>
              seasonOutage
                ? Effect.fail(
                    new MetadataPlugin.MetadataRequestFailed({
                      provider: "tmdb",
                      operation: "seasonDetails",
                      status: 503,
                      detail: "unexpected status",
                    }),
                  )
                : Effect.succeed({
                    provider: "tmdb",
                    season: 1,
                    ids: { tmdb: "2001", imdb: undefined, tvdb: undefined },
                    images: { poster: "https://image.tmdb.org/t/p/w500/season-1.jpg" },
                    episodes: [
                      {
                        season: 1,
                        episode: 1,
                        ids: { tmdb: "1001", imdb: undefined, tvdb: undefined },
                        title: "Pilot",
                        plot: "Provider episode plot.",
                        airDate: "2021-01-01",
                        runtimeMinutes: 42,
                        credits: [
                          {
                            personId: "3001",
                            name: "Gus Guest",
                            kind: "guest-star",
                            role: "Visitor",
                            order: 0,
                          },
                        ],
                        images: { still: "https://image.tmdb.org/t/p/w300/s01e01.jpg" },
                      },
                      {
                        season: 1,
                        episode: 2,
                        ids: { tmdb: "1002", imdb: undefined, tvdb: undefined },
                        title: "Second",
                        plot: "Second episode plot.",
                        airDate: "2021-01-08",
                        runtimeMinutes: 43,
                        credits: [],
                        images: {},
                      },
                    ],
                  }),
            episodeDetails: () =>
              Effect.fail(
                new MetadataPlugin.MetadataRequestFailed({
                  provider: "tmdb",
                  operation: "episodeDetails",
                  status: 404,
                  detail: "unexpected status",
                }),
              ),
            collectionDetails: () =>
              Effect.fail(
                new MetadataPlugin.MetadataRequestFailed({
                  provider: "tmdb",
                  operation: "collectionDetails",
                  status: 404,
                  detail: "unexpected status",
                }),
              ),
            personDetails: () =>
              Effect.fail(
                new MetadataPlugin.MetadataRequestFailed({
                  provider: "tmdb",
                  operation: "personDetails",
                  status: 404,
                  detail: "unexpected status",
                }),
              ),
          });

          const config = testConfigLayer({ LIBRARY_ROOTS: target.root });
          const memory = yield* Layer.build(MemoryLibrary.layer);
          const store = Context.get(memory, MemoryLibrary.Service);
          const sink = Context.get(memory, LibrarySink.Service);

          const buildScanner = () =>
            Layer.build(
              LibraryScanner.layer.pipe(
                Layer.provide(Layer.succeed(LibrarySink.Service, sink)),
                Layer.provide(MetadataResolver.layer),
                Layer.provide(Layer.succeed(MetadataPlugin.Service, plugin)),
                Layer.provide(
                  Layer.succeed(
                    Omdb.Service,
                    Omdb.Service.of({ available: false, ratings: () => Effect.succeed({}) }),
                  ),
                ),
                Layer.provide(MediaTools.layer),
                Layer.provide(config),
              ),
            ).pipe(Effect.map((built) => Context.get(built, LibraryScanner.Service)));

          const libraryId = LibraryId.make("returning-and-multi-root-season-outage");
          const initialScanner = yield* buildScanner();

          // Initial scan indexes root A's S01E01 with full provider IDs and credits.
          const initial = yield* initialScanner.scan({
            libraryId,
            root: rootA,
            mode: "incremental",
          });

          assert.deepStrictEqual([initial.processed, initial.failed], [2, 0]);

          // Remove S01E01 and scan so it is marked missing and omitted from previousIndex.
          yield* fs.remove(episodePathA);

          const whileMissing = yield* initialScanner.scan({
            libraryId,
            root: rootA,
            mode: "incremental",
          });

          assert.strictEqual(whileMissing.missing, 1);

          // Restore S01E01 on root A and scan both root A (returning file) and root B (other root)
          // while season details return 503.
          yield* copyBytes(path.join(target.movies, library.messyMovie), episodePathA);
          seasonOutage = true;

          const outageScanner = yield* buildScanner();

          const returningDuringOutage = yield* outageScanner.scan({
            libraryId,
            root: rootA,
            mode: "incremental",
          });

          assert.deepStrictEqual(
            [returningDuringOutage.processed, returningDuringOutage.failed],
            [1, 0],
          );

          const otherRootDuringOutage = yield* outageScanner.scan({
            libraryId,
            root: rootB,
            mode: "incremental",
          });

          assert.deepStrictEqual(
            [otherRootDuringOutage.processed, otherRootDuringOutage.failed],
            [2, 0],
          );

          // Stored episode/season metadata, IDs, and credits on S01E01 remain intact for both the
          // returning file and root B's copy, while root B's brand-new S01E02 is still indexed
          // with local fallback metadata and preserves Season 1's IDs.
          const filesDuringOutage = yield* store.files(libraryId);

          const episodeA = filesDuringOutage.find((file) =>
            file.record.relativePath.endsWith("S01E01 - Pilot.mkv"),
          );

          const episodeCopyB = filesDuringOutage.find((file) =>
            file.record.relativePath.endsWith("S01E01 - Alternate Title.mkv"),
          );

          const episodeB = filesDuringOutage.find((file) =>
            file.record.relativePath.endsWith("S01E02 - Second.mkv"),
          );

          assert.isDefined(episodeA);
          assert.isFalse(episodeA.missing);
          assert.strictEqual(episodeA.record.episode?.title, "Pilot");
          assert.strictEqual(episodeA.record.episode?.plot, "Provider episode plot.");
          assert.strictEqual(episodeA.record.episode?.ids.tmdb, "1001");
          assert.strictEqual(episodeA.record.episode?.seasonIds.tmdb, "2001");
          assert.deepStrictEqual(
            episodeA.record.episode?.credits.map((credit) => credit.name),
            ["Gus Guest"],
          );

          assert.isDefined(episodeCopyB);
          assert.isFalse(episodeCopyB.missing);
          assert.strictEqual(episodeCopyB.record.episode?.title, "Pilot");
          assert.strictEqual(episodeCopyB.record.episode?.plot, "Provider episode plot.");
          assert.strictEqual(episodeCopyB.record.episode?.ids.tmdb, "1001");
          assert.strictEqual(episodeCopyB.record.episode?.seasonIds.tmdb, "2001");
          assert.deepStrictEqual(
            episodeCopyB.record.episode?.credits.map((credit) => credit.name),
            ["Gus Guest"],
          );

          assert.isDefined(episodeB);
          assert.isFalse(episodeB.missing);
          assert.strictEqual(episodeB.record.episode?.title, "Second");
          assert.strictEqual(episodeB.record.episode?.seasonIds.tmdb, "2001");

          // Once the outage clears, a full scan populates S01E02's provider metadata cleanly.
          seasonOutage = false;

          const recoveredB = yield* outageScanner.scan({
            libraryId,
            root: rootB,
            mode: "full",
          });

          assert.deepStrictEqual([recoveredB.processed, recoveredB.failed], [2, 0]);

          const filesAfterRecovery = yield* store.files(libraryId);

          const addedB = filesAfterRecovery.find((file) =>
            file.record.relativePath.endsWith("S01E02 - Second.mkv"),
          );

          assert.isDefined(addedB);
          assert.strictEqual(addedB.record.episode?.ids.tmdb, "1002");
          assert.strictEqual(addedB.record.episode?.seasonIds.tmdb, "2001");
        }),
    );
  });
});
