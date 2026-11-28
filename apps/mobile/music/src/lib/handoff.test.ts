import { HELD_CARDS } from "@media/mobile-core/handoff";
import { createPlatform } from "@media/sdk/promise";
import type { PlatformSdk } from "@media/sdk/promise";
import * as FakeConvex from "@media/sdk/testing/fake-convex";
import { Reply } from "@media/sdk/testing/fake-convex";
import { Effect, Option, Schema } from "effect";
import type { Scope } from "effect";
import { describe, expect, it } from "vitest";

import { detailStateOf, unavailableFrom } from "./detail-state";
import type { DetailState } from "./detail-state";
import { createMusicHandoffs, pageContent } from "./handoff";
import type { AlbumLine, MusicHandoffs, PageContent } from "./handoff";
import { asAlbumId, asArtistId, asPlaylistId } from "./models";
import type { AlbumDetail, AlbumId, ArtistDetail, ArtistId, Playlist, PlaylistId } from "./models";
import { settledOf } from "./platform";
import { albumOf, artistOf } from "./test-fixtures";

type Music = PlatformSdk["music"];

/** The first page of rows each page asks for, as `useAllPages` asks for it. */
const FIRST_PAGE = { numItems: 100, cursor: null };

const PAGE_DONE = { isDone: true, continueCursor: "end" };

/** What a fake call asked for. */
const decodeArgs = Schema.decodeUnknownOption(
  Schema.Struct({
    albumId: Schema.optional(Schema.String),
    artistId: Schema.optional(Schema.String),
    playlistId: Schema.optional(Schema.String),
  }),
);

const idOf = (args: Schema.Json): string =>
  Option.match(decodeArgs(args), {
    onNone: () => "",
    onSome: (decoded) => decoded.albumId ?? decoded.artistId ?? decoded.playlistId ?? "",
  });

/** The album `id` as the core answers it, titled `title`. */
const albumAnswer = (id: string, title = `Album ${id}`) => ({
  album: { ...albumOf(title), id },
  durationMs: 2_400_000,
  genre: "Trip-Hop",
  format: "FLAC",
});

const playlistOf = (id: string, name = `Playlist ${id}`): Playlist => ({
  id: asPlaylistId(id),
  name,
  description: null,
  trackCount: 0,
  durationMs: 0,
  artUrls: [],
  updatedAt: 0,
  owner: null,
  visibility: "private",
  sharedWithPeople: false,
  access: "owner",
});

/** How the fake core answers each record: its answer, or a failure, after a delay. */
interface Core {
  readonly delayOf?: (id: string) => number;
  readonly titleOf?: (id: string) => string;
  readonly failOf?: (id: string) => "not_found" | "forbidden" | null;
}

/** A fake handler answering the record a call names with `value`, or `core`'s failure for it. */
const answering =
  (core: Required<Core>, value: (id: string) => Schema.Json) =>
  (request: { readonly args: Schema.Json }) => {
    const id = idOf(request.args);
    const failure = core.failOf(id);

    return Effect.as(
      Effect.sleep(`${core.delayOf(id)} millis`),
      failure === null
        ? Reply.Success({ value: value(id) })
        : Reply.Failure({ code: failure, message: failure }),
    );
  };

/**
 * A platform over a fake core that answers the album, artist, and playlist pages' queries for
 * every id, as `core` says.
 */
const platformAnswering = ({
  delayOf = () => 0,
  titleOf = (id) => `Record ${id}`,
  failOf = () => null,
}: Core = {}): Effect.Effect<
  { readonly music: Music; readonly fake: FakeConvex.FakeConvex },
  never,
  Scope.Scope
> => {
  const answer = (value: (id: string) => Schema.Json) =>
    answering({ delayOf, titleOf, failOf }, value);

  return Effect.gen(function* () {
    const fake = yield* FakeConvex.make;

    const page = { page: [], ...PAGE_DONE };

    yield* fake.handle(
      "music/albums:get",
      answer((id) => albumAnswer(id, titleOf(id))),
    );
    yield* fake.handle(
      "music/albums:tracks",
      answer(() => page),
    );
    yield* fake.handle(
      "music/artists:get",
      answer((id) => ({ artist: { ...artistOf(titleOf(id)), id }, topTracks: [] })),
    );
    yield* fake.handle(
      "music/artists:albums",
      answer(() => page),
    );
    yield* fake.handle(
      "music/playlists:get",
      answer((id) => playlistOf(id, titleOf(id))),
    );
    yield* fake.handle(
      "music/playlists:items",
      answer(() => page),
    );

    const platform = createPlatform({
      url: fake.url,
      signInUrl: fake.signInUrl,
      connection: "http",
    });

    yield* Effect.addFinalizer(() => Effect.promise(() => platform.dispose()));

    return { music: platform.music, fake };
  });
};

/** Waits until `ready` holds, checking every 20 ms for up to 5 s. */
const until = (ready: () => boolean): Effect.Effect<void> =>
  Effect.gen(function* () {
    for (let tries = 0; tries < 250 && !ready(); tries += 1) yield* Effect.sleep("20 millis");
  });

/** A record and its rows as the page joins them, from what the SDK holds for the page's queries. */
const joined = <Facts, Row, Detail>(
  facts: Facts | Error | undefined,
  rows: { readonly page: ReadonlyArray<Row> } | Error | undefined,
  join: (facts: Facts, rows: ReadonlyArray<Row>) => Detail,
): DetailState<Detail> => {
  if (facts instanceof Error) return unavailableFrom(facts, "failed");

  if (rows instanceof Error) return unavailableFrom(rows, "failed");

  return detailStateOf(
    facts === undefined || rows === undefined ? undefined : join(facts, rows.page),
    "failed",
  );
};

/** What the album page of `albumId` reads from the SDK as it renders. */
const albumState = (music: Music, albumId: AlbumId): DetailState<AlbumDetail> =>
  joined(
    settledOf(music.albums.get.watch({ albumId }).getSnapshot()),
    settledOf(music.albums.tracks.watch({ albumId, paginationOpts: FIRST_PAGE }).getSnapshot()),
    (facts, tracks) => ({ ...facts, tracks }),
  );

/** What the artist page of `artistId` reads from the SDK as it renders. */
const artistState = (music: Music, artistId: ArtistId): DetailState<ArtistDetail> =>
  joined(
    settledOf(music.artists.get.watch({ artistId }).getSnapshot()),
    settledOf(music.artists.albums.watch({ artistId, paginationOpts: FIRST_PAGE }).getSnapshot()),
    (found, albums) => ({ artist: found.artist, topTracks: found.topTracks, albums }),
  );

/** What the playlist page of `playlistId` reads from the SDK as it renders. */
const playlistState = (music: Music, playlistId: PlaylistId) =>
  joined(
    settledOf(music.playlists.get.watch({ playlistId }).getSnapshot()),
    settledOf(
      music.playlists.items.watch({ playlistId, paginationOpts: FIRST_PAGE }).getSnapshot(),
    ),
    (playlist, items) => ({ playlist, items }),
  );

/**
 * What a page draws, by id: the card's while it loads, the answer's once ready. A query's state
 * alone, with no card, draws a blank while it loads.
 */
const drawn = <Card extends { readonly id: string }, Detail>(
  content: PageContent<Card, Detail> | DetailState<Detail>,
  detailId: (detail: Detail) => string,
): string => {
  if (content.kind === "ready") return `answer ${detailId(content.detail)}`;

  if (content.kind !== "loading") return content.kind;

  return "card" in content && content.card !== null ? `card ${content.card.id}` : "blank";
};

/**
 * The album page of `albumId`, as it renders: the card the handoff holds under its id, read once
 * as it mounts, and the state of its own queries. `draws(stateOf)` gives what it draws when handed
 * the state the SDK holds for `stateOf`, its own album unless a test hands it another, as a page
 * whose route changed under it without a remount would hold it.
 */
const openAlbumPage = (music: Music, handoffs: MusicHandoffs, albumId: AlbumId) => {
  const handed = handoffs.album.cardFor(albumId);

  return {
    handed,
    draws: (stateOf: AlbumId = albumId, card: AlbumLine | null = handed) =>
      drawn(
        pageContent(albumId, card, albumState(music, stateOf), (detail) => detail.album.id),
        (detail) => detail.album.id,
      ),
  };
};

const albumCard = (id: string, title = `Album ${id}`): AlbumLine => ({
  ...albumOf(title),
  id: asAlbumId(id),
});

const answered = (state: DetailState<unknown>): boolean => state.kind !== "loading";

describe("a press on an album, an artist, or a playlist", () => {
  it("starts its page's first queries as the finger goes down, so the page joins them", async () => {
    const asked = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { music, fake } = yield* platformAnswering();
          const handoffs = createMusicHandoffs(music);

          handoffs.album.pressing(albumCard("al"));
          handoffs.artist.pressing({ id: asArtistId("ar"), name: "Artist", artUrl: null });
          handoffs.playlist.pressing(playlistOf("pl"));

          // Nothing has mounted a page yet: only the presses follow the queries.
          yield* until(
            () =>
              answered(albumState(music, asAlbumId("al"))) &&
              answered(artistState(music, asArtistId("ar"))) &&
              answered(playlistState(music, asPlaylistId("pl"))),
          );

          expect(drawn(albumState(music, asAlbumId("al")), (detail) => detail.album.id)).toBe(
            "answer al",
          );

          expect(drawn(artistState(music, asArtistId("ar")), (detail) => detail.artist.id)).toBe(
            "answer ar",
          );

          expect(
            drawn(playlistState(music, asPlaylistId("pl")), (detail) => detail.playlist.id),
          ).toBe("answer pl");

          const paths = [
            "music/albums:get",
            "music/albums:tracks",
            "music/artists:get",
            "music/artists:albums",
            "music/playlists:get",
            "music/playlists:items",
          ];

          const requests = yield* Effect.forEach(paths, (path) =>
            Effect.map(fake.requestsTo(path), (sent) => sent.map((request) => idOf(request.args))),
          );

          return Object.fromEntries(paths.map((path, index) => [path, requests[index]]));
        }),
      ),
    );

    // One request per query, each for the pressed record, and none a page would add.
    expect(asked).toEqual({
      "music/albums:get": ["al"],
      "music/albums:tracks": ["al"],
      "music/artists:get": ["ar"],
      "music/artists:albums": ["ar"],
      "music/playlists:get": ["pl"],
      "music/playlists:items": ["pl"],
    });
  });

  it("hands each kind of page only its own kind's cards", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { music } = yield* platformAnswering();
          const handoffs = createMusicHandoffs(music);

          // One raw id pressed as an album: the artist and playlist pages of that id get no card.
          handoffs.album.pressing(albumCard("same"));

          expect(handoffs.album.cardFor(asAlbumId("same"))?.id).toBe("same");
          expect(handoffs.artist.cardFor(asArtistId("same"))).toBeNull();
          expect(handoffs.playlist.cardFor(asPlaylistId("same"))).toBeNull();
        }),
      ),
    );
  });
});

describe("an album's page", () => {
  it("draws only its own album after Back from an album that had not answered", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { music } = yield* platformAnswering({
            delayOf: (id) => (id === "a" ? 400 : 0),
          });

          const handoffs = createMusicHandoffs(music);
          const a = asAlbumId("a");
          const b = asAlbumId("b");

          handoffs.album.pressing(albumCard("a"));
          const pageOfA = openAlbumPage(music, handoffs, a);

          expect(pageOfA.draws()).toBe("card a");

          // Back before A answers, then B.
          handoffs.album.pressing(albumCard("b"));
          const pageOfB = openAlbumPage(music, handoffs, b);

          expect(pageOfB.draws()).toBe("card b");

          yield* until(() => answered(albumState(music, b)));
          expect(pageOfB.draws()).toBe("answer b");

          // A's answer lands late: B's page draws none of it, nor A's card.
          yield* until(() => answered(albumState(music, a)));
          expect(pageOfB.draws()).toBe("answer b");
          expect(pageOfB.draws(a, pageOfA.handed)).toBe("blank");
        }),
      ),
    );
  });

  it("keeps each page on its own album from A to B on A's page and Back", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { music } = yield* platformAnswering({
            delayOf: (id) => (id === "b" ? 300 : 0),
          });

          const handoffs = createMusicHandoffs(music);
          const a = asAlbumId("a");
          const b = asAlbumId("b");

          handoffs.album.pressing(albumCard("a"));
          const pageOfA = openAlbumPage(music, handoffs, a);

          yield* until(() => answered(albumState(music, a)));
          expect(pageOfA.draws()).toBe("answer a");

          // B from A's page, such as from the artist's album rail: B's card while A's answer is
          // held.
          handoffs.album.pressing(albumCard("b"));
          const pageOfB = openAlbumPage(music, handoffs, b);

          expect(pageOfB.draws()).toBe("card b");
          expect(pageOfB.draws(a, pageOfA.handed)).toBe("blank");

          yield* until(() => answered(albumState(music, b)));
          expect(pageOfB.draws()).toBe("answer b");

          // Back to A: its page still draws A, whatever B's page held.
          expect(pageOfA.draws()).toBe("answer a");
          expect(pageOfA.draws(b, pageOfB.handed)).toBe("blank");
        }),
      ),
    );
  });

  it("ends on the server's album when the card was renamed or removed", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { music } = yield* platformAnswering({
            titleOf: (id) => (id === "renamed" ? "Blue Lines (Remastered)" : `Album ${id}`),
            failOf: (id) => (id === "removed" ? "not_found" : null),
          });

          const handoffs = createMusicHandoffs(music);
          const renamed = asAlbumId("renamed");
          const removed = asAlbumId("removed");

          handoffs.album.pressing(albumCard("renamed", "Blue Lines"));
          handoffs.album.pressing(albumCard("removed"));

          yield* until(
            () => answered(albumState(music, renamed)) && answered(albumState(music, removed)),
          );

          const onRenamed = pageContent(
            renamed,
            handoffs.album.cardFor(renamed),
            albumState(music, renamed),
            (detail) => detail.album.id,
          );

          expect(onRenamed.kind === "ready" ? onRenamed.detail.album.title : onRenamed.kind).toBe(
            "Blue Lines (Remastered)",
          );

          expect(openAlbumPage(music, handoffs, removed).draws()).toBe("unavailable");
        }),
      ),
    );
  });
});

describe("an artist's and a playlist's pages", () => {
  it("draw their own card, then end on the answer or on losing access", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { music } = yield* platformAnswering({
            delayOf: () => 100,
            failOf: (id) => (id === "unshared" ? "forbidden" : null),
          });

          const handoffs = createMusicHandoffs(music);
          const artist = asArtistId("ar");
          const kept = asPlaylistId("kept");
          const unshared = asPlaylistId("unshared");

          handoffs.artist.pressing({ id: artist, name: "Massive Attack", artUrl: null });
          handoffs.playlist.pressing(playlistOf("kept"));
          handoffs.playlist.pressing(playlistOf("unshared"));

          const artistPage = () =>
            drawn(
              pageContent(
                artist,
                handoffs.artist.cardFor(artist),
                artistState(music, artist),
                (detail) => detail.artist.id,
              ),
              (detail) => detail.artist.id,
            );

          const playlistPage = (id: PlaylistId) =>
            drawn(
              pageContent(
                id,
                handoffs.playlist.cardFor(id),
                playlistState(music, id),
                (detail) => detail.playlist.id,
              ),
              (detail) => detail.playlist.id,
            );

          expect(artistPage()).toBe("card ar");
          expect(playlistPage(kept)).toBe("card kept");
          expect(playlistPage(unshared)).toBe("card unshared");

          yield* until(
            () =>
              answered(artistState(music, artist)) &&
              answered(playlistState(music, kept)) &&
              answered(playlistState(music, unshared)),
          );

          expect(artistPage()).toBe("answer ar");
          expect(playlistPage(kept)).toBe("answer kept");
          expect(playlistPage(unshared)).toBe("unavailable");
        }),
      ),
    );
  });
});

describe("the music handoffs' cards", () => {
  it("drop the album pressed longest ago once more than the limit are held", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { music } = yield* platformAnswering();
          const handoffs = createMusicHandoffs(music);

          for (let index = 0; index <= HELD_CARDS; index += 1) {
            handoffs.album.pressing(albumCard(`a${index}`));
          }

          expect(handoffs.album.cardFor(asAlbumId("a0"))).toBeNull();
          expect(handoffs.album.cardFor(asAlbumId("a1"))?.id).toBe("a1");
          expect(handoffs.album.cardFor(asAlbumId(`a${HELD_CARDS}`))?.id).toBe(`a${HELD_CARDS}`);
        }),
      ),
    );
  });
});
