import { NodeServices } from "@effect/platform-node";
import { assert, describe, it, layer } from "@effect/vitest";
import { MediaFileId } from "@lar-media/contracts/ids";
import {
  resolveSegments,
  visibleSegment,
  watchedAtMs,
  type MediaSegment,
} from "@lar-media/contracts/segments";
import { Effect, FileSystem, Layer, Path, Struct } from "effect";
import * as fc from "fast-check";

import * as MediaTools from "../media/media-tools.ts";
import type { CheckedMediaFile } from "../playback/file-resolver.ts";
import { ffmpegAvailable } from "../testing/fixture-library.ts";
import { testConfigLayer } from "../testing/test-config.ts";
import { parseAss, subtitleCandidates } from "./subtitles-cues.ts";
import { detectSubtitles, readSubtitleTracks } from "./subtitles.ts";

const duration = 600_000;

const spoken = (startMs: number) => ({ startMs, endMs: startMs + 1000, role: "dialogue" }) as const;

const credits = {
  kind: "credits",
  source: "chapter",
  startMs: 500_000,
  endMs: duration,
  confidence: 0.95,
  final: true,
} as const;

const script = (events: string) =>
  "[Script Info]\nScriptType: v4.00+\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n" +
  events;

const cue = (line: string) =>
  parseAss(script("Dialogue: 0,0:00:01.00,0:00:04.00,Default,,0,0,0,," + line), duration)[0];

const detect = (events: string, candidates: ReadonlyArray<MediaSegment> = []) =>
  resolveSegments(
    subtitleCandidates([parseAss(script(events), duration)], duration, true, candidates),
    duration,
  );

describe("subtitle evidence", () => {
  it("anchors recaps at the start of an opening and ignores isolated stingers", () => {
    const stinger = "Dialogue: 0,0:00:01.00,0:00:04.00,Default,,0,0,0,,Previously on Our Show\n";

    assert.deepEqual(detect(stinger), []);
    assert.deepEqual(
      detect(stinger + "Dialogue: 0,0:00:40.00,0:01:59.00,OP_Romaji,,0,0,0,,Hello, world"),
      [
        { kind: "recap", startMs: 1000, endMs: 40_000, confidence: 0.74, source: "subtitle" },
        { kind: "intro", startMs: 40_000, endMs: 119_000, confidence: 0.92, source: "subtitle" },
      ],
    );
  });

  it("recognizes a speaker tag or missing space before a show title", () => {
    assert.equal(cue("[older Sam] Previously on Our Show")?.role, "recap");
    assert.equal(cue("Previously onOur Show")?.role, "recap");
    assert.equal(cue("[Previously on Our Show]")?.role, "recap");
    assert.equal(cue("Previously only one person knew.")?.role, "dialogue");
  });

  it("leaves an unexplained tail after an ending song playable", () => {
    const song = { role: "ending", startMs: 540_000, endMs: 595_000 } as const;

    assert.isFalse(
      subtitleCandidates([[song]], duration, true, []).some((s) => s.kind === "credits" && s.final),
    );
    assert.deepEqual(subtitleCandidates([[song]], 595_500, true, []), [
      {
        kind: "credits",
        source: "subtitle",
        startMs: song.startMs,
        endMs: song.endMs,
        confidence: 0.92,
        final: true,
      },
    ]);
  });

  it("keeps the cold open after a recap even when the title song starts much later", () => {
    const speech = [{ ...spoken(3400), role: "recap" as const }, spoken(9200), spoken(12500)];

    const theme = {
      kind: "intro",
      startMs: 95_000,
      endMs: 112_000,
      source: "audio",
      confidence: 0.7,
    } as const;

    for (const endMs of [16_391, 80_080]) {
      const track = endMs === 16_391 ? [...speech, spoken(17_520)] : speech;

      const result = subtitleCandidates([track], duration, true, [theme], endMs);
      assert.deepEqual(
        result.find((s) => s.kind === "recap"),
        {
          kind: "recap",
          source: "subtitle",
          confidence: 0.74,
          startMs: 3400,
          endMs,
        },
      );
    }

    assert.deepEqual(subtitleCandidates([[spoken(3000)]], duration, true, [], 21_000), []);
  });

  it("stops at a dialogue break and never treats a distant theme as the end of a recap", () => {
    const theme = {
      kind: "intro",
      startMs: 154_000,
      endMs: 184_000,
      source: "audio",
      confidence: 0.9,
    } as const;

    const speech = [
      { ...spoken(2100), role: "recap" as const },
      ...Array.from({ length: 10 }, (_, i) => spoken(3300 + i * 3000)),
    ];

    const detectRecap = (resume: number) =>
      subtitleCandidates([[...speech, spoken(resume)]], duration, true, [theme]).find(
        (segment) => segment.kind === "recap",
      );

    assert.equal(detectRecap(38_100)?.endMs, 31_300);
    assert.isUndefined(detectRecap(32_000));
  });

  it("allows a long karaoke run to suggest an intro but never an Insert song", () => {
    const karaoke = [
      "Dialogue: 0,0:00:10.00,0:00:20.00,Default,,0,0,0,,{\\k50}one",
      "Dialogue: 0,0:00:21.00,0:00:35.00,Default,,0,0,0,,{\\K50}two",
      "Dialogue: 0,0:00:36.00,0:00:45.00,Default,,0,0,0,,{\\kf50}three",
      "Dialogue: 0,0:00:46.00,0:01:05.00,Default,,0,0,0,,{\\ko50}four",
    ].join("\n");

    assert.deepEqual(detect(karaoke), [
      { kind: "intro", startMs: 10_000, endMs: 65_000, confidence: 0.68, source: "subtitle" },
    ]);
    assert.deepEqual(detect(karaoke.replaceAll("Default", "Insert OP")), []);
    assert.deepEqual(detect(karaoke.replaceAll("Default,,", "Default,Insert,")), []);
  });

  it("keeps an insert song inside a late dialogue gap and stops a preview at a scene break", () => {
    const events = [
      "Dialogue: 0,0:08:10.00,0:08:12.00,Default,,0,0,0,,Hello",
      "Dialogue: 0,0:08:13.00,0:08:15.00,Default,,0,0,0,,It's me.",
      "Dialogue: 0,0:08:16.00,0:08:18.00,Default,,0,0,0,,Ready?",
      "Dialogue: 0,0:08:19.00,0:08:20.00,Default,,0,0,0,,Yes.",
      "Dialogue: 0,0:08:21.00,0:09:24.00,Insert Song,,0,0,0,,{\\k20}Here we go!",
      "Dialogue: 0,0:09:25.00,0:09:28.00,Default,,0,0,0,,Next time on Lar",
      "Dialogue: 0,0:09:29.00,0:09:34.00,Default,,0,0,0,,The journey continues.",
      "Dialogue: 0,0:09:52.00,0:09:58.00,Default,,0,0,0,,I'm still here.",
    ];

    assert.deepEqual(detect(events.join("\n")), [
      { kind: "preview", startMs: 565_000, endMs: 574_000, source: "subtitle", confidence: 0.73 },
    ]);
  });

  it("rejects malformed timestamps, sparse music captions and Ed as a speaker", () => {
    assert.deepEqual(
      detect(
        [
          "Dialogue: 0,0:00:60.00,0:01:59.00,OP,,0,0,0,,Bad",
          "Dialogue: 0,0:09:10.00,0:09:55.00,Default,Ed,0,0,0,,Hello",
          "Dialogue: 0,0:09:59.00,0:09:02.00,ED,,0,0,0,,Backwards",
          "Dialogue: 0,0:09:58.00,0:10:00.00,Default,,0,0,0,,♪ goodnight ♪",
        ].join("\n"),
      ),
      [],
    );
  });

  it("keeps a late gap across subtitle tracks for editors only", () => {
    const translation = [490_000, 493_000, 496_000, 499_000, 560_000, 565_000].map(spoken);

    const suggestions = subtitleCandidates([translation], duration, false, []);

    assert.deepEqual(suggestions.filter(visibleSegment), []);
    assert.deepEqual(suggestions, [
      {
        kind: "credits",
        source: "subtitle",
        startMs: 500_000,
        endMs: 558_000,
        confidence: 0.5,
        final: false,
      },
    ]);
    assert.deepEqual(subtitleCandidates([translation, [spoken(530_000)]], duration, false, []), []);
    assert.deepEqual(subtitleCandidates([translation.slice(2)], duration, false, []), []);
  });

  it("keeps manual credits untouched and lands before a scene after a minute of silence", async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 560_000, max: 599_000 }), (startMs) => {
        const dialogue = [spoken(startMs)];
        const manual = { ...credits, source: "manual" } as const;
        const protectedCredits = subtitleCandidates([dialogue], duration, false, [credits]);
        const timeline = resolveSegments([credits, ...protectedCredits], duration);

        assert.strictEqual(timeline[0]?.endMs, startMs - 2000);
        assert.strictEqual(watchedAtMs(timeline, duration), duration);
        assert.deepEqual(subtitleCandidates([dialogue], duration, false, [manual]), [manual]);
      }),
    );
  });
});

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folder = yield* fs.makeTempDirectoryScoped({ prefix: "lar-cues-" });
  const flags = { forced: false, hearingImpaired: true, default: true };

  const file: CheckedMediaFile = {
    path: path.join(folder, "episode.mkv"),
    fileId: MediaFileId.make("episode"),
    modifiedAtMs: 1,
    sizeBytes: 1,
    subtitles: [],
    probe: {
      container: "mkv",
      formatName: "matroska,webm",
      startSeconds: 0,
      durationSeconds: 600,
      chapters: [],
      audio: [],
      subtitles: [],
    },
  };

  const sidecar = Effect.fnUntraced(function* (format: "ass" | "srt" | "vtt", contents: string) {
    const readPath = path.join(folder, "episode." + format);

    yield* fs.writeFileString(readPath, contents);

    return { ...flags, path: readPath, readPath, format };
  });

  const mux = Effect.fnUntraced(function* (
    input: string,
    codec: "ass" | "subrip" | "hdmv_pgs_subtitle",
  ) {
    const tools = yield* MediaTools.Service;

    yield* tools.ffmpeg([
      "-nostdin",
      "-v",
      "error",
      "-copyts",
      "-f",
      "lavfi",
      "-i",
      "color=d=1:s=16x16",
      "-i",
      input,
      "-map",
      "0:0",
      "-map",
      "1:0",
      "-threads",
      "1",
      "-c:v",
      "mpeg4",
      "-c:s",
      "copy",
      file.path,
    ]);

    const kind: "bitmap" | "text" = codec === "hdmv_pgs_subtitle" ? "bitmap" : "text";

    const embedded: CheckedMediaFile = {
      ...file,
      probe: Struct.assign(file.probe, { subtitles: [{ ...flags, index: 1, kind, codec }] }),
    };

    return embedded;
  });

  return { file, sidecar, mux };
});

const services = Layer.merge(
  NodeServices.layer,
  MediaTools.layer.pipe(Layer.provideMerge(testConfigLayer({}))),
);

describe.skipIf(!(await ffmpegAvailable()))("local subtitle extraction", () => {
  layer(services)((test) => {
    test.effect(
      "reads sidecar captions and a WebVTT preview, leaving movies alone",
      () =>
        Effect.gen(function* () {
          const { file, sidecar, mux } = yield* fixture;

          const srt = yield* sidecar(
            "srt",
            "1\n00:00:01,000 --> 00:00:04,000\n<i>Previously on Lar</i>\n\n2\n00:00:06,000 --> 00:00:09,000\nWhere?\n\n3\n00:00:12,000 --> 00:00:18,000\nOver here.\n\n4\n00:00:40,000 --> 00:00:43,000\nHello.\n",
          );

          const vtt = yield* sidecar(
            "vtt",
            "WEBVTT\n\n09:35.000 --> 09:40.000\nNext time on Lar\n\n09:41.000 --> 09:55.000\nWelcome back.\n",
          );

          const episode = { ...file, subtitles: [srt, vtt] };

          assert.deepEqual(yield* detectSubtitles(episode, duration, true, []), [
            { kind: "recap", startMs: 1000, endMs: 18_000, source: "subtitle", confidence: 0.74 },
            {
              kind: "preview",
              startMs: 575_000,
              endMs: 595_000,
              source: "subtitle",
              confidence: 0.73,
            },
          ]);
          assert.deepEqual(yield* detectSubtitles(episode, duration, false, []), []);
          const embedded = yield* mux(srt.readPath, "subrip");

          assert.strictEqual(
            (yield* detectSubtitles(embedded, duration, true, []))[0]?.endMs,
            18_000,
          );
        }),
      30_000,
    );

    test.effect(
      "preserves styled endings in both ASS sources and ignores missing or forced tracks",
      () =>
        Effect.gen(function* () {
          const { file, sidecar, mux } = yield* fixture;

          const ass = yield* sidecar(
            "ass",
            script(
              "Dialogue: 0,0:08:30.00,0:09:48.00,ED1,,0,0,0,,Goodnight\nDialogue: 0,0:09:51.00,0:09:53.00,Default,,0,0,0,,Wait!\n",
            ),
          );

          const embedded = yield* mux(ass.readPath, "ass");

          const expected: ReadonlyArray<MediaSegment> = [
            {
              kind: "credits",
              source: "subtitle",
              startMs: 510_000,
              endMs: 588_000,
              final: false,
              confidence: 0.92,
            },
          ];

          assert.deepEqual(
            yield* detectSubtitles({ ...file, subtitles: [ass] }, duration, true, []),
            expected,
          );
          assert.deepEqual(yield* detectSubtitles(embedded, duration, true, []), expected);

          const unreadable = {
            ...file,
            subtitles: [
              { ...ass, readPath: ass.path + ".missing" },
              { ...ass, forced: true },
            ],
          };

          assert.deepEqual(yield* detectSubtitles(unreadable, duration, true, [credits]), [
            credits,
          ]);
        }),
      30_000,
    );

    test.effect(
      "uses PGS timing to protect a returning scene with and without chapter evidence",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const { file, mux } = yield* fixture;
          const input = file.path + ".sup";

          // A composition with no objects, followed by the end of its display set.
          const packets = [493, 495, 497, 499, 578, 580].flatMap((second) =>
            ["16000b0780043810000080000000", "800000"].map((data) => {
              const header = Buffer.alloc(10);

              header.write("PG");
              header.writeUInt32BE(second * 90_000, 2);

              return Buffer.concat([header, Buffer.from(data, "hex")]);
            }),
          );

          yield* fs.writeFile(input, Buffer.concat(packets));
          const embedded = yield* mux(input, "hdmv_pgs_subtitle");

          assert.deepEqual(yield* detectSubtitles(embedded, duration, false, [credits]), [
            { ...credits, endMs: 576_000, final: false, source: "subtitle", confidence: 0.8 },
          ]);
          assert.deepEqual(yield* detectSubtitles(embedded, duration, false, []), [
            {
              ...credits,
              startMs: 499_000,
              endMs: 576_000,
              final: false,
              source: "subtitle",
              confidence: 0.5,
            },
          ]);
        }),
      30_000,
    );

    test.effect(
      "bounds embedded text extraction to head and tail windows while keeping absolute timestamps",
      () =>
        Effect.gen(function* () {
          const tools = yield* MediaTools.Service;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const folder = yield* fs.makeTempDirectoryScoped();
          const srt = path.join(folder, "long.srt");
          const mkv = path.join(folder, "long.mkv");
          const longMs = 1_800_000;

          yield* fs.writeFileString(
            srt,
            [
              "1\n00:00:02,000 --> 00:00:05,000\nPreviously on Long Show",
              "2\n00:00:10,000 --> 00:00:14,000\nWe saw a clue.",
              "3\n00:00:16,000 --> 00:00:20,000\nAnd then it vanished.",
              "4\n00:00:28,000 --> 00:00:31,000\nNew episode begins.",
              "5\n00:15:00,000 --> 00:15:03,000\nMiddle act dialogue.",
              "6\n00:29:15,000 --> 00:29:18,000\nAfter credits twist!",
            ].join("\n\n") + "\n",
          );

          yield* tools.ffmpeg([
            "-nostdin",
            "-v",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "color=c=black:s=64x64:r=1:d=1800",
            "-i",
            srt,
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-g",
            "60",
            "-c:s",
            "subrip",
            mkv,
          ]);

          const info = yield* fs.stat(mkv);

          const longFile: CheckedMediaFile = {
            fileId: MediaFileId.make("long"),
            path: mkv,
            sizeBytes: Number(info.size),
            modifiedAtMs: 1_760_000_000_000,
            subtitles: [],
            probe: {
              formatName: "matroska",
              container: "mkv",
              startSeconds: 0,
              durationSeconds: 1800,
              audio: [],
              subtitles: [
                {
                  index: 1,
                  codec: "subrip",
                  kind: "text",
                  default: true,
                  forced: false,
                  hearingImpaired: false,
                },
              ],
              chapters: [],
            },
          };

          const lateCredits: MediaSegment = {
            kind: "credits",
            source: "chapter",
            startMs: 1_650_000,
            endMs: longMs,
            confidence: 0.95,
            final: true,
          };

          const episodeResult = yield* detectSubtitles(longFile, longMs, true, [lateCredits]);

          assert.deepEqual(
            episodeResult.find((segment) => segment.kind === "recap"),
            {
              kind: "recap",
              source: "subtitle",
              startMs: 2000,
              endMs: 20_000,
              confidence: 0.74,
            },
          );
          assert.deepEqual(
            episodeResult.find((segment) => segment.kind === "credits"),
            {
              ...lateCredits,
              endMs: 1_753_000,
              final: false,
              source: "subtitle",
              confidence: 0.8,
            },
          );

          const movieResult = yield* detectSubtitles(longFile, longMs, false, [lateCredits]);

          assert.deepEqual(movieResult, [
            {
              ...lateCredits,
              endMs: 1_753_000,
              final: false,
              source: "subtitle",
              confidence: 0.8,
            },
          ]);
        }),
      60_000,
    );

    test.effect(
      "normalizes embedded cue timestamps before applying duration bounds when startSeconds is positive",
      () =>
        Effect.gen(function* () {
          const tools = yield* MediaTools.Service;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const folder = yield* fs.makeTempDirectoryScoped();
          const srt = path.join(folder, "offset.srt");
          const mkv = path.join(folder, "offset.mkv");
          const longMs = 1_800_000;

          // With a 60s start offset, playback 1370s sits inside the tail window (protectStart = 1350s)
          // and playback 1770s lies at source timestamp 1830s (> 1800s duration).
          yield* fs.writeFileString(
            srt,
            [
              "1\n00:22:50,000 --> 00:22:53,000\nEarly tail dialogue!",
              "2\n00:29:30,000 --> 00:29:33,000\nPost-credits dialogue!",
            ].join("\n\n") + "\n",
          );

          yield* tools.ffmpeg([
            "-nostdin",
            "-v",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "color=c=black:s=64x64:r=1:d=1800",
            "-i",
            srt,
            "-output_ts_offset",
            "60",
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-g",
            "60",
            "-c:s",
            "subrip",
            mkv,
          ]);

          const info = yield* fs.stat(mkv);

          const offsetFile: CheckedMediaFile = {
            fileId: MediaFileId.make("offset"),
            path: mkv,
            sizeBytes: Number(info.size),
            modifiedAtMs: 1_760_000_000_000,
            subtitles: [],
            probe: {
              formatName: "matroska",
              container: "mkv",
              startSeconds: 60,
              durationSeconds: 1800,
              audio: [],
              subtitles: [
                {
                  index: 1,
                  codec: "subrip",
                  kind: "text",
                  default: true,
                  forced: false,
                  hearingImpaired: false,
                },
              ],
              chapters: [],
            },
          };

          const lateCredits: MediaSegment = {
            kind: "credits",
            source: "chapter",
            startMs: 1_650_000,
            endMs: longMs,
            confidence: 0.95,
            final: true,
          };

          const tracks = yield* readSubtitleTracks(offsetFile, longMs, false);

          assert.deepEqual(
            tracks[0]?.map((item) => item.startMs),
            [1_370_000, 1_770_000],
          );

          const result = yield* detectSubtitles(offsetFile, longMs, false, [lateCredits]);

          assert.deepEqual(result, [
            {
              ...lateCredits,
              endMs: 1_768_000,
              final: false,
              source: "subtitle",
              confidence: 0.8,
            },
          ]);
        }),
      60_000,
    );
  });
});
