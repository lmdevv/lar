import { join } from "node:path";

import { Internal } from "@lar-media/contracts/errors";
import { DirectoryStation } from "@lar-media/contracts/models/radio-directory";
import { Clock, Effect, Fiber, Option, Schema, Scope, Stream } from "effect";
import type { HttpClientResponse } from "effect/http";

import * as Files from "../music-files.ts";
import { stationOf } from "./catalog.ts";
import { stationUrl } from "./network.ts";

const MAX_BYTES = 128 * 1024 * 1024;

const MAX_ROWS = 100_000;

const MAX_ROW_CHARS = 64 * 1024;

const PROGRESS_INTERVAL_MS = 500;

const PROGRESS_BATCH_ROWS = 1_000;

const decodeRows = Schema.decodeOption(Schema.fromJsonString(Schema.Array(Schema.Unknown)));

/** Decode batches of complete rows so an entire mirror response never has to fit in a string. */
export const readStations = Effect.fnUntraced(function* (
  response: HttpClientResponse.HttpClientResponse,
  onProgress?: (stations: ReadonlyArray<DirectoryStation>) => Effect.Effect<void>,
) {
  const corrupt = new Internal({ message: "Radio Browser sent an unreadable directory" });

  const bytes: Stream.Stream<Uint8Array, Internal> =
    response.headers["content-encoding"] === "gzip"
      ? Stream.fromReadableStream({
          evaluate: () =>
            Stream.toReadableStream(
              response.stream.pipe(Stream.map((chunk): NodeJS.BufferSource => chunk.slice())),
            ).pipeThrough(new DecompressionStream("gzip")),
          onError: () => corrupt,
        })
      : response.stream.pipe(Stream.mapError(() => corrupt));

  const stations = new Map<string, DirectoryStation>();
  let size = 0;
  let rows = 0;
  let pending = "";
  let atStart = true;

  let depth = 0;
  let quoted = false;
  let escaped = false;

  const consume = (text: string, final: boolean) => {
    let end = final ? pending.length : -1;

    // Only commas in the outer array end a row. Keep quote and escape state across chunks.
    for (let i = 0; i < text.length; i++) {
      const char = text[i];

      if (escaped) escaped = false;
      else if (char === '"') quoted = !quoted;
      else if (quoted) escaped = char === "\\";
      else if (char === "{" || char === "[") depth++;
      else if (char === "}" || char === "]") depth--;
      else if (char === "," && depth === 1) {
        const boundary = pending.length + i;

        if (boundary - end - 1 > MAX_ROW_CHARS) return false;
        end = boundary;
      }
    }

    pending += text;

    if (pending.length - end - 1 > MAX_ROW_CHARS) return false;

    if (end < 0) return true;

    const prefix = atStart ? "" : "[";
    const batch = decodeRows(prefix + (final ? pending : pending.slice(0, end) + "]"));

    if (Option.isNone(batch) || batch.value.length === 0) return false;
    rows += batch.value.length;

    if (rows > MAX_ROWS) return false;

    for (const row of batch.value) {
      const station = stationOf(row);

      if (station !== null) stations.set(station.stationuuid, station);
    }

    pending = pending.slice(end + 1);
    atStart = false;

    return true;
  };

  let publishedCount = 0;
  let lastPublishedAt = Number.NEGATIVE_INFINITY;

  yield* Effect.scoped(
    Effect.gen(function* () {
      const progressScope = yield* Scope.Scope;
      let flushFiber: Fiber.Fiber<void> | undefined;

      const flush = Effect.gen(function* () {
        if (onProgress === undefined || stations.size === publishedCount) return;
        publishedCount = stations.size;
        lastPublishedAt = yield* Clock.currentTimeMillis;
        yield* onProgress([...stations.values()]);
      });

      yield* bytes.pipe(
        Stream.timeoutOrElse({ duration: "10 seconds", orElse: () => Stream.fail(corrupt) }),
        Stream.tap((chunk) => {
          size += chunk.byteLength;

          return size <= MAX_BYTES ? Effect.void : Effect.fail(corrupt);
        }),
        Stream.decodeText(),
        Stream.runForEach((text) =>
          Effect.gen(function* () {
            if (!consume(text, false)) return yield* corrupt;

            if (onProgress !== undefined && stations.size > publishedCount) {
              const now = yield* Clock.currentTimeMillis;

              if (
                publishedCount === 0 ||
                now - lastPublishedAt >= PROGRESS_INTERVAL_MS ||
                stations.size - publishedCount >= PROGRESS_BATCH_ROWS
              ) {
                if (flushFiber !== undefined) {
                  yield* Fiber.interrupt(flushFiber);
                  flushFiber = undefined;
                }

                yield* flush;
              } else if (flushFiber === undefined) {
                const delay = Math.max(1, PROGRESS_INTERVAL_MS - (now - lastPublishedAt));

                flushFiber = yield* Effect.sleep(delay).pipe(
                  Effect.andThen(
                    Effect.suspend(() => {
                      flushFiber = undefined;

                      return flush;
                    }),
                  ),
                  Effect.forkIn(progressScope),
                );
              }
            }

            return undefined;
          }),
        ),
        Effect.mapError(() => corrupt),
      );
    }),
  );

  if (!consume("", true) || stations.size === 0) return yield* corrupt;

  return [...stations.values()];
});

const storedStation = DirectoryStation.check(
  Schema.makeFilter(
    (station) =>
      stationUrl(station.streamUrl) !== null &&
      (station.homepageUrl === null || stationUrl(station.homepageUrl) !== null) &&
      (station.faviconUrl === null || stationUrl(station.faviconUrl) !== null),
  ),
);

const Snapshot = Schema.Struct({
  host: Schema.String,
  etag: Schema.NullOr(
    Schema.String.check(Schema.isPattern(/^(?:W\/)?"[!#-~]*"$/u), Schema.isMaxLength(512)),
  ),
  checkedAt: Schema.Finite,
  stations: Schema.Array(storedStation).check(Schema.isMinLength(1), Schema.isMaxLength(MAX_ROWS)),
});

/** A validator belongs to the mirror that issued it. */
export interface Snapshot extends Schema.Schema.Type<typeof Snapshot> {}

/** Parse cached bytes independently of the upstream representation. */
const parseSnapshot = Schema.decodeOption(Schema.fromJsonString(Snapshot));

/** Keep the last usable directory outside the artwork and metadata caches, even during startup pruning. */
export const snapshotStore = (dataDir: string) => {
  const folder = join(dataDir, "music");
  const file = join(folder, "radio-directory-v1.json");

  const read = Files.readWholeFile(file).pipe(
    Effect.map((bytes) => parseSnapshot(new TextDecoder().decode(bytes))),
    Effect.orElseSucceed(() => Option.none<Snapshot>()),
  );

  const write = (snapshot: Snapshot) =>
    Files.makeDirectory(folder).pipe(
      Effect.andThen(() =>
        Files.writeFileAtomic(file, new TextEncoder().encode(JSON.stringify(snapshot)), "refresh"),
      ),
      Effect.tapError(() => Effect.logWarning("RadioDirectory.snapshot_write_failed")),
      Effect.ignore,
    );

  return { read, write };
};

/** Discard malformed validators before constructing request headers. */
export const etagOf = (response: HttpClientResponse.HttpClientResponse): string | null =>
  Option.getOrNull(Schema.decodeUnknownOption(Snapshot.fields.etag)(response.headers["etag"]));
