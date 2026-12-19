import { NodeServices } from "@effect/platform-node";
import { assert, describe, it, layer } from "@effect/vitest";
import { visibleSegment } from "@lar-media/contracts/segments";
import { Effect, FileSystem, Layer, Schema } from "effect";

import * as MediaTools from "../media/media-tools.ts";
import { ffmpegAvailable } from "../testing/fixture-library.ts";
import { testConfigLayer } from "../testing/test-config.ts";
import { Fingerprint, fingerprint, matchSeason } from "./audio.ts";

const words = (seed: number, length: number) => {
  let value = seed;

  return Array.from({ length }, () => {
    value = (Math.imul(1664525, value) + 1013904223) >>> 0;

    return value;
  });
};

const window = (values: readonly number[]): Fingerprint => ({ startMs: 0, values, silence: [] });

it.effect("keeps a recurring score over a closing scene out of the player", () =>
  Effect.gen(function* () {
    const song = words(41, 240);

    const matches = yield* matchSeason([
      { fileId: "scene", durationMs: 300_000, credits: { ...window(song), startMs: 180_000 } },
      { fileId: "roll", durationMs: 300_000, credits: { ...window(song), startMs: 264_000 } },
    ]);

    assert.lengthOf(matches.get("scene") ?? [], 1);
    assert.deepEqual(matches.get("scene")?.filter(visibleSegment), []);
    assert.lengthOf(matches.get("roll")?.filter(visibleSegment) ?? [], 1);
  }),
);

it.effect("matches two themes in one season without assigning one to a special", () =>
  Effect.gen(function* () {
    const theme = words(17, 240);
    const second = words(35, 300);

    const results = yield* matchSeason([
      { fileId: "a", durationMs: 600_000, intro: window(theme) },
      {
        fileId: "b",
        durationMs: 600_000,
        intro: window([...words(3, 100), ...theme.map((n) => (n ^ 32) >>> 0)]),
      },
      { fileId: "c", durationMs: 600_000, intro: window([...words(7, 40), ...theme]) },
      { fileId: "d", durationMs: 600_000, intro: window(second) },
      { fileId: "e", durationMs: 600_000, intro: window([...words(8, 120), ...second]) },
      { fileId: "special", durationMs: 600_000, intro: window(words(1, 720)) },
    ]);

    assert.equal(results.size, 5);
    assert.isFalse(results.has("special"));
    assert.equal(results.get("a")?.[0]?.startMs, 0);
    assert.isAtLeast(results.get("b")?.[0]?.confidence ?? 0, 0.85);
    assert.isBelow(results.get("e")?.[0]?.confidence ?? 1, 0.85);
    assert.closeTo(results.get("e")?.[0]?.startMs ?? 0, 16_000, 500);
  }),
);

it.effect("does not skip the last line of a cold open after a pause", () =>
  Effect.gen(function* () {
    const theme = words(17, 240);

    const intro = {
      ...window([...words(3, 100), ...theme]),
      silence: [{ startMs: 11_000, endMs: 12_000 }],
    };

    const matches = yield* matchSeason([
      { fileId: "a", durationMs: 600_000, intro: window(theme) },
      { fileId: "b", durationMs: 600_000, intro },
    ]);

    assert.isAbove(matches.get("b")?.[0]?.startMs ?? 0, 13_500);
  }),
);

it.effect("prefers each title sequence to the studio ident shared by both groups", () =>
  Effect.gen(function* () {
    const ident = words(1, 160);

    const episodes = Array.from({ length: 6 }, (_, i) => ({
      fileId: String(i),
      durationMs: 600_000,
      intro: window([...ident, ...words(20 + i, 50 * i + 40), ...words(i < 3 ? 2 : 3, 360)]),
    }));

    const matches = yield* matchSeason(episodes);

    assert.equal(matches.size, episodes.length);
    assert.deepEqual(yield* matchSeason(episodes.toReversed()), matches);

    for (const pair of matches.values()) {
      assert.isAbove(pair[0]?.startMs ?? 0, 23_000);
      assert.isAtLeast(pair[0]?.confidence ?? 0, 0.85);
    }
  }),
);

it.effect(
  "bridges a noisy mix inside the song without extending the skip through a noisy outro",
  () =>
    Effect.gen(function* () {
      const original = words(6, 192);

      const mix = original.map((word, i) =>
        (i >= 64 && i < 96) || i >= 160 ? (word ^ 31) >>> 0 : word,
      );

      const matches = yield* matchSeason([
        { fileId: "a", durationMs: 600_000, intro: window(original) },
        { fileId: "b", durationMs: 600_000, intro: window(mix) },
      ]);

      assert.closeTo(matches.get("b")?.[0]?.endMs ?? 0, 21_110, 1);
    }),
);

it.effect("only transfers a short manual intro when its audio aligns", () =>
  Effect.gen(function* () {
    const short = words(1, 40);
    const other = words(2, 130);

    const result = yield* matchSeason([
      {
        fileId: "manual",
        durationMs: 600_000,
        intro: window([...short, ...other]),
        manual: [{ kind: "intro", source: "manual", startMs: 0, endMs: 8_000, confidence: 1 }],
      },
      { fileId: "shift", durationMs: 600_000, intro: window([...words(4, 100), ...short]) },
      { fileId: "wrong", durationMs: 600_000, intro: window(other) },
    ]);

    assert.deepEqual(result.get("shift"), [
      { kind: "intro", startMs: 12_381, endMs: 20_381, confidence: 0.9, source: "audio" },
    ]);
    assert.isFalse(result.has("wrong"));
  }),
);

it.effect("ignores a shared logo followed by silence and rejects half-word collisions", () =>
  Effect.gen(function* () {
    const logo = words(1, 80);
    const silence = Array.from({ length: 1000 }, () => 0x216df9ff);
    const story = words(5, 500);
    const first = window([...logo, ...silence, ...story]);
    const second = window([...logo, ...silence, ...story.map((n) => (n ^ 0xffff) >>> 0)]);

    const results = yield* matchSeason([
      { fileId: "first", durationMs: 600_000, intro: first, credits: first },
      { fileId: "second", durationMs: 600_000, intro: second, credits: second },
    ]);

    assert.equal(results.size, 0);
  }),
);

it("rejects corrupt words from disk", () => {
  assert.isFalse(Schema.is(Fingerprint)(window([-1])));
  assert.isFalse(Schema.is(Fingerprint)(window([0x100000000])));
});

const tools = MediaTools.layer.pipe(
  Layer.provide(testConfigLayer({ FFMPEG_PATH: process.env["FFMPEG_PATH"] ?? "ffmpeg" })),
  Layer.provideMerge(NodeServices.layer),
);

describe.skipIf(!(await ffmpegAvailable()))("FFmpeg", () => {
  layer(tools, { excludeTestServices: true })((ff) => {
    ff.effect("reports unreadable input as a tool failure", () =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(fingerprint("/dev/null", 240_000, "intro"));

        assert.equal(error.tool, "ffmpeg");
      }),
    );

    ff.effect(
      "finds the recurring audio across channel layouts and seeks the tail without skipping a stinger",
      () =>
        Effect.gen(function* () {
          const ffmpeg = yield* MediaTools.Service;
          const muxers = yield* ffmpeg.ffmpeg(["-muxers"]);

          const fs = yield* FileSystem.FileSystem;
          const dir = yield* fs.makeTempDirectoryScoped();

          if (!muxers.includes("chromaprint")) {
            const path = `${dir}/audio.wav`;

            yield* ffmpeg.ffmpeg(["-f", "lavfi", "-i", "sine=d=30", path]);

            const error = yield* Effect.flip(fingerprint(path, 120_000, "intro"));

            assert.match(error.stderr, /chromaprint|fp_format/i);

            return;
          }

          const inputs = [
            { fileId: "stereo", at: 6000, channels: 2, rate: 3 },
            { fileId: "surround", at: 17_357, channels: 6, rate: 3 },
            { fileId: "mono", at: 21_165, channels: 1, rate: 3 },
            { fileId: "unrelated", at: 8000, channels: 1, rate: 17 },
          ];

          const episodes = yield* Effect.forEach(inputs, ({ fileId, at, channels, rate }) =>
            Effect.gen(function* () {
              const path = `${dir}/${fileId}.flac`;
              const melody = `aevalsrc=0.7*sin(2*PI*(280+137*sin(${String(rate)}*t))*t):s=24000:d=26`;

              const source = [
                `${melody},asplit[h][t]`,
                `[h]adelay=${String(at)}:all=1[head]`,
                "[t]adelay=206000:all=1[tail]",
                `sine=f=${String(200 * channels)}:d=6:r=24000,adelay=234000:all=1[scene]`,
                "[head][tail][scene]amix=inputs=3:normalize=0",
              ].join(";");

              yield* ffmpeg.ffmpeg([
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                source,
                "-ac",
                String(channels),
                path,
              ]);

              const intro = yield* fingerprint(path, 240_000, "intro");
              const credits = yield* fingerprint(path, 240_000, "credits");

              assert.equal(credits.startMs, 204_000);
              assert.isTrue(Schema.is(Fingerprint)(intro));

              return { fileId, durationMs: 240_000, intro, credits };
            }),
          );

          const results = yield* matchSeason(episodes);

          assert.isFalse(results.has("unrelated"));

          for (const { fileId, at } of inputs.slice(0, 3)) {
            const [intro, credits] = results.get(fileId) ?? [];

            assert.equal(intro?.kind, "intro");
            assert.closeTo(intro?.startMs ?? 0, at, 100);
            assert.closeTo(intro?.endMs ?? 0, at + 26_000, 100);
            assert.isAtLeast(intro?.confidence ?? 0, 0.85);
            assert.equal(credits?.kind, "credits");
            assert.isFalse(credits?.kind === "credits" && credits.final);
            assert.isBelow(credits?.confidence ?? 1, 0.85);
            assert.closeTo(credits?.startMs ?? 0, 206_000, 100);
            assert.closeTo(credits?.endMs ?? 0, 232_000, 100);
          }
        }),
      30_000,
    );
  });
});
