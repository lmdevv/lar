import { NodeServices } from "@effect/platform-node";
import { assert, describe, layer } from "@effect/vitest";
import { Duration, Effect, FileSystem, Layer, Option, Path, Predicate, Redacted } from "effect";

import * as MediaTools from "../media/media-tools.ts";
import { ffmpegAvailable } from "../testing/fixture-library.ts";
import { testConfigLayer } from "../testing/test-config.ts";
import * as AlignmentProvider from "./provider.ts";
import { startFakeAlignmentServer } from "./testing/fake-alignment-server.ts";

const hasFfmpeg = await ffmpegAvailable();

/** Generates a real 2-second 440 Hz tone WAV file via ffmpeg so tests exercise real extraction. */
const makeAudioFixture = Effect.fnUntraced(function* (dir: string, name: string = "fixture.wav") {
  const tools = yield* MediaTools.Service;
  const path = yield* Path.Path;
  const filePath = path.join(dir, name);

  yield* tools.ffmpeg([
    "-hide_banner",
    "-nostdin",
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:duration=2",
    "-ac",
    "2",
    "-ar",
    "44100",
    "-y",
    filePath,
  ]);

  return filePath;
});

describe.skipIf(!hasFfmpeg)("AlignmentProvider", () => {
  layer(
    Layer.mergeAll(MediaTools.layer, NodeServices.layer).pipe(
      Layer.provideMerge(testConfigLayer({})),
      Layer.provideMerge(NodeServices.layer),
    ),
  )((it) => {
    it.effect(
      "extracts 16 kHz mono WAV via ffmpeg, posts multipart form, and decodes top-level words",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "align-provider-" });
          const audioPath = yield* makeAudioFixture(dir);

          const server = yield* startFakeAlignmentServer(() => ({
            status: 200,
            body: JSON.stringify({
              language: "en",
              words: [
                { word: "Hello", start: 0.25, end: 0.7 },
                { word: "world", start: 0.75, end: 1.3 },
              ],
            }),
          }));

          const provider = yield* AlignmentProvider.make({
            baseUrl: Option.some(server.url),
            apiKey: Option.some(Redacted.make("top-secret-token")),
            model: Option.some("whisper-large-v3"),
          });

          assert.isTrue(provider.enabled);

          const result = yield* provider.transcribeWords({
            audioPath,
            language: "en-US",
            durationSeconds: 2,
          });

          assert.strictEqual(result.language, "en");
          assert.deepStrictEqual(result.words, [
            { text: "Hello", startMs: 250, endMs: 700 },
            { text: "world", startMs: 750, endMs: 1300 },
          ]);

          const [req] = server.requests();
          assert.isDefined(req);
          assert.strictEqual(req.method, "POST");
          assert.strictEqual(req.path, "/v1/audio/transcriptions");
          assert.strictEqual(req.authorization, "Bearer top-secret-token");
          assert.include(req.contentType ?? "", "multipart/form-data");

          const bodyText = req.body.toString("latin1");
          assert.include(bodyText, 'name="model"\r\n\r\nwhisper-large-v3');
          assert.include(bodyText, 'name="response_format"\r\n\r\nverbose_json');
          assert.include(bodyText, 'name="timestamp_granularities[]"\r\n\r\nword');
          assert.include(bodyText, 'name="language"\r\n\r\nen');
          assert.include(bodyText, 'filename="audio.wav"');
          // Real RIFF WAVE header extracted by ffmpeg.
          assert.include(bodyText, "RIFF");
          assert.include(bodyText, "WAVE");
        }),
    );

    it.effect(
      "decodes segment-nested WhisperX word timestamps when top-level words are absent",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "align-segments-" });
          const audioPath = yield* makeAudioFixture(dir);

          const server = yield* startFakeAlignmentServer(() => ({
            status: 200,
            body: JSON.stringify({
              language: "en",
              segments: [
                { words: [{ word: "First", start: 0.1, end: 0.4 }] },
                { words: [{ word: "Second", start: 0.8, end: 1.2 }] },
              ],
            }),
          }));

          const provider = yield* AlignmentProvider.make({
            baseUrl: Option.some(server.url),
            apiKey: Option.none(),
            model: Option.none(),
          });

          const result = yield* provider.transcribeWords({ audioPath });

          assert.deepStrictEqual(result.words, [
            { text: "First", startMs: 100, endMs: 400 },
            { text: "Second", startMs: 800, endMs: 1200 },
          ]);
        }),
    );

    it.effect("returns AlignmentDisabled when ALIGNMENT_URL is unset", () =>
      Effect.gen(function* () {
        const provider = yield* AlignmentProvider.make({
          baseUrl: Option.none(),
          apiKey: Option.none(),
          model: Option.none(),
        });

        assert.isFalse(provider.enabled);

        const error = yield* provider
          .transcribeWords({ audioPath: "/nonexistent/audio.wav" })
          .pipe(Effect.flip);

        assert.isTrue(Predicate.isTagged(error, "AlignmentDisabled"));
      }),
    );

    it.effect("maps HTTP 429, HTTP 500, timeouts, and malformed payloads to typed errors", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "align-errors-" });
        const audioPath = yield* makeAudioFixture(dir);

        // 429 with Retry-After
        const rateLimited = yield* startFakeAlignmentServer(() => ({
          status: 429,
          headers: { "retry-after": "12" },
          body: JSON.stringify({ error: "slow down" }),
        }));

        const p429 = yield* AlignmentProvider.make({
          baseUrl: Option.some(rateLimited.url),
          apiKey: Option.none(),
          model: Option.none(),
        });

        const e429 = yield* p429.transcribeWords({ audioPath }).pipe(Effect.flip);
        assert.isTrue(Predicate.isTagged(e429, "AlignmentUnavailable"));

        if (Predicate.isTagged(e429, "AlignmentUnavailable")) {
          assert.strictEqual(e429.reason, "rate_limited");
          assert.strictEqual(e429.status, 429);
          assert.strictEqual(e429.retryAfterMs, 12_000);
        }

        // 500 server error
        const serverErr = yield* startFakeAlignmentServer(() => ({
          status: 500,
          body: "internal error",
        }));

        const p500 = yield* AlignmentProvider.make({
          baseUrl: Option.some(serverErr.url),
          apiKey: Option.none(),
          model: Option.none(),
        });

        const e500 = yield* p500.transcribeWords({ audioPath }).pipe(Effect.flip);
        assert.isTrue(Predicate.isTagged(e500, "AlignmentUnavailable"));

        if (Predicate.isTagged(e500, "AlignmentUnavailable")) {
          assert.strictEqual(e500.reason, "server_error");
          assert.strictEqual(e500.status, 500);
        }

        // Timeout
        const slow = yield* startFakeAlignmentServer(() => ({
          status: 200,
          body: JSON.stringify({ words: [] }),
          delayMs: 2000,
        }));

        const pTimeout = yield* AlignmentProvider.make({
          baseUrl: Option.some(slow.url),
          apiKey: Option.none(),
          model: Option.none(),
          requestTimeout: Duration.millis(200),
        });

        const eTimeout = yield* pTimeout.transcribeWords({ audioPath }).pipe(Effect.flip);
        assert.isTrue(Predicate.isTagged(eTimeout, "AlignmentUnavailable"));

        if (Predicate.isTagged(eTimeout, "AlignmentUnavailable")) {
          assert.strictEqual(eTimeout.reason, "timeout");
        }

        // Malformed JSON schema
        const malformed = yield* startFakeAlignmentServer(() => ({
          status: 200,
          body: JSON.stringify({ words: [{ word: 123, start: "bad", end: null }] }),
        }));

        const pBad = yield* AlignmentProvider.make({
          baseUrl: Option.some(malformed.url),
          apiKey: Option.none(),
          model: Option.none(),
        });

        const eBad = yield* pBad.transcribeWords({ audioPath }).pipe(Effect.flip);
        assert.isTrue(Predicate.isTagged(eBad, "AlignmentMalformed"));
      }),
    );

    it.effect(
      "fails with AlignmentAudioFailed without leaking paths or secrets on unreadable audio",
      () =>
        Effect.gen(function* () {
          const server = yield* startFakeAlignmentServer(() => ({
            status: 200,
            body: JSON.stringify({ words: [] }),
          }));

          const secretKey = "ultra-secret-alignment-token";
          const secretPath = "/tmp/private-secret-folder/movie-secret.mkv";

          const provider = yield* AlignmentProvider.make({
            baseUrl: Option.some(server.url),
            apiKey: Option.some(Redacted.make(secretKey)),
            model: Option.none(),
          });

          const error = yield* provider
            .transcribeWords({ audioPath: secretPath })
            .pipe(Effect.flip);

          assert.isTrue(Predicate.isTagged(error, "AlignmentAudioFailed"));
          assert.notInclude(error.message, secretPath);
          assert.notInclude(error.message, secretKey);
          assert.strictEqual(server.requests().length, 0);
        }),
    );

    it.effect(
      "accepts null optional fields, WhisperX unaligned tokens, and ALIGNMENT_URL ending with /v1",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "align-compat-" });
          const audioPath = yield* makeAudioFixture(dir);

          let callCount = 0;

          const server = yield* startFakeAlignmentServer(() => {
            callCount += 1;

            if (callCount === 1) {
              // speaches / faster-whisper-server: segments: null, language: null, unaligned WhisperX tokens
              return {
                status: 200,
                body: JSON.stringify({
                  language: null,
                  segments: null,
                  words: [
                    { word: "Year", start: 0.1, end: 0.4 },
                    { word: "2024" },
                    { word: "—", start: null, end: null },
                    { word: "begins", start: 0.6, end: 1.0 },
                  ],
                }),
              };
            }

            // words: null with segment-nested words and null segment words
            return {
              status: 200,
              body: JSON.stringify({
                language: null,
                words: null,
                segments: [
                  { words: null },
                  {
                    words: [
                      { word: "Segment", start: 0.2, end: 0.5 },
                      { word: "99" },
                      { word: "word", start: 0.6, end: 0.9 },
                    ],
                  },
                ],
              }),
            };
          });

          const providerWithV1 = yield* AlignmentProvider.make({
            baseUrl: Option.some(`${server.url}/v1`),
            apiKey: Option.none(),
            model: Option.none(),
          });

          const first = yield* providerWithV1.transcribeWords({ audioPath, durationSeconds: 2 });
          assert.strictEqual(first.language, null);
          assert.deepStrictEqual(first.words, [
            { text: "Year", startMs: 100, endMs: 400 },
            { text: "begins", startMs: 600, endMs: 1000 },
          ]);

          const providerWithTrailingSlash = yield* AlignmentProvider.make({
            baseUrl: Option.some(`${server.url}/v1/`),
            apiKey: Option.none(),
            model: Option.none(),
          });

          const second = yield* providerWithTrailingSlash.transcribeWords({
            audioPath,
            durationSeconds: 2,
          });

          assert.strictEqual(second.language, null);
          assert.deepStrictEqual(second.words, [
            { text: "Segment", startMs: 200, endMs: 500 },
            { text: "word", startMs: 600, endMs: 900 },
          ]);

          const requests = server.requests();
          assert.strictEqual(requests.length, 2);
          assert.strictEqual(requests[0]?.path, "/v1/audio/transcriptions");
          assert.strictEqual(requests[1]?.path, "/v1/audio/transcriptions");
        }),
    );

    it.effect(
      "extracts 24 kbps Ogg Opus when durationSeconds is 0 and receives delayed fake-server replies",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "align-opus-" });
          const audioPath = yield* makeAudioFixture(dir);

          const server = yield* startFakeAlignmentServer(() => ({
            status: 200,
            delayMs: 60,
            body: JSON.stringify({
              language: "en",
              words: [{ word: "Opus", start: 0.2, end: 0.6 }],
            }),
          }));

          const provider = yield* AlignmentProvider.make({
            baseUrl: Option.some(server.url),
            apiKey: Option.none(),
            model: Option.none(),
          });

          const result = yield* provider.transcribeWords({
            audioPath,
            durationSeconds: 0,
          });

          assert.deepStrictEqual(result.words, [{ text: "Opus", startMs: 200, endMs: 600 }]);

          const [req] = server.requests();
          assert.isDefined(req);
          const bodyText = req.body.toString("latin1");
          assert.include(bodyText, 'filename="audio.ogg"');
          assert.include(bodyText, "OggS");
        }),
    );
  });
});
