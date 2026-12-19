import { DatabaseSync } from "node:sqlite";

import { Effect, FileSystem, Option, Path, Schema } from "effect";

import { JobFailed } from "../core/core-jobs.ts";
import * as MediaConfig from "../media-config.ts";
import { Fingerprint } from "./audio.ts";

// The windows depend on the cut and the extraction algorithm, never on edits to skip markers.
const VERSION = 1;

const Revision = Schema.Struct({
  fileId: Schema.NonEmptyString,
  sizeBytes: Schema.Int,
  modifiedAtMs: Schema.Finite,
});

interface Revision extends Schema.Schema.Type<typeof Revision> {}

interface Cut extends Revision {
  readonly durationMs: number;
}

const Samples = Schema.Struct({
  intro: Schema.optionalKey(Fingerprint),
  credits: Schema.optionalKey(Fingerprint),
});

type Samples = typeof Samples.Type;

const decodeSamples = Schema.decodeUnknownOption(Schema.fromJsonString(Samples));

const decodePage = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ ...Revision.fields, id: Schema.Int, version: Schema.Int })),
);

const unavailable = () =>
  new JobFailed({ message: "The segment fingerprint cache is unavailable", retry: true });

const cachePath = Effect.gen(function* () {
  const config = yield* MediaConfig.Service;
  const path = yield* Path.Path;
  const directory = path.join(config.dataDir, "segments");

  return { directory, filename: path.join(directory, "fingerprints.sqlite") };
});

// Open only for a bounded read or write. Neither ffmpeg nor the catalog lookup holds a SQLite lock.
const query = Effect.fnUntraced(function* <A>(run: (db: DatabaseSync) => A) {
  const fs = yield* FileSystem.FileSystem;
  const { directory, filename } = yield* cachePath;

  yield* fs.makeDirectory(directory, { recursive: true }).pipe(Effect.mapError(unavailable));

  return yield* Effect.try({
    try: () => {
      using db = new DatabaseSync(filename);

      db.exec(`CREATE TABLE IF NOT EXISTS fingerprints (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        fileId TEXT NOT NULL UNIQUE,
        sizeBytes INTEGER NOT NULL,
        modifiedAtMs REAL NOT NULL,
        durationMs REAL NOT NULL,
        version INTEGER NOT NULL,
        samples TEXT NOT NULL
      ) STRICT`);

      return run(db);
    },
    catch: unavailable,
  });
});

/** Loads just the requested cuts. Invalid payloads are cache misses and can be rebuilt. */
export const loadFingerprints = (files: readonly Cut[]) =>
  query((db) => {
    const find = db.prepare(`SELECT samples FROM fingerprints
      WHERE fileId = ? AND sizeBytes = ? AND modifiedAtMs = ? AND durationMs = ? AND version = ?`);

    const found = new Map<string, Samples>();

    for (const file of files) {
      const row = find.get(
        file.fileId,
        file.sizeBytes,
        file.modifiedAtMs,
        file.durationMs,
        VERSION,
      );

      if (row === undefined) continue;

      const samples = decodeSamples(row.samples);

      if (Option.isSome(samples)) found.set(file.fileId, samples.value);
    }

    return found;
  });

/** Atomically replaces this file's windows. An absent window can be retried independently. */
export const storeFingerprints = (file: Cut, samples: Samples) =>
  query((db) => {
    db.prepare(`INSERT OR REPLACE INTO fingerprints
      (fileId, sizeBytes, modifiedAtMs, durationMs, version, samples) VALUES (?, ?, ?, ?, ?, ?)`).run(
      file.fileId,
      file.sizeBytes,
      file.modifiedAtMs,
      file.durationMs,
      VERSION,
      JSON.stringify(samples),
    );
  });

/**
 * Reconciles batches of up to 100 revisions with the catalog. Replacing a file gives it a fresh
 * row ID, so a sweep in flight cannot remove newly computed windows for the same file.
 */
export const pruneFingerprints = Effect.fn("Segments.pruneFingerprints")(function* <E, R>(
  live: (entries: readonly Revision[]) => Effect.Effect<readonly string[], E, R>,
) {
  const fs = yield* FileSystem.FileSystem;
  const { filename } = yield* cachePath;

  if (!(yield* fs.exists(filename).pipe(Effect.mapError(unavailable)))) return;

  let cursor = "";

  for (;;) {
    const rows = yield* query((db) =>
      db
        .prepare(`SELECT id, fileId, sizeBytes, modifiedAtMs, version FROM fingerprints
        WHERE fileId > ? ORDER BY fileId LIMIT 100`)
        .all(cursor),
    );

    const page = yield* decodePage(rows).pipe(Effect.mapError(unavailable));
    const last = page.at(-1);

    if (last === undefined) return;

    cursor = last.fileId;

    const keep = new Set(
      yield* live(
        page.map(({ fileId, sizeBytes, modifiedAtMs }) => ({ fileId, sizeBytes, modifiedAtMs })),
      ),
    );

    const stale = page.flatMap((row) =>
      row.version === VERSION && keep.has(row.fileId) ? [] : [row.id],
    );

    if (stale.length > 0) {
      yield* query((db) => {
        db.prepare("DELETE FROM fingerprints WHERE id IN (SELECT value FROM json_each(?))").run(
          JSON.stringify(stale),
        );
      });
    }
  }
});
