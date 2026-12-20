import { DatabaseSync } from "node:sqlite";

import { Effect, FileSystem, Option, Path, Schema } from "effect";

import { JobFailed } from "../core/core-jobs.ts";
import * as MediaConfig from "../media-config.ts";
import { Fingerprint } from "./audio.ts";

// The windows depend on the cut and the extraction algorithm, never on edits to skip markers.
// Version 2 stores Chromaprint words packed as base64 little-endian uint32 bytes for fast reads.
const VERSION = 2;

const LEGACY_VERSION = 1;

const MAX_WORDS = Math.ceil(600_000 / ((1365 * 1000) / 11_025));

const Revision = Schema.Struct({
  fileId: Schema.NonEmptyString,
  sizeBytes: Schema.Int,
  modifiedAtMs: Schema.Finite,
});

interface Revision extends Schema.Schema.Type<typeof Revision> {}

interface Cut extends Revision {
  readonly durationMs: number;
}

const Interval = Schema.Struct({ startMs: Schema.Natural, endMs: Schema.Natural });

const PackedFingerprint = Schema.Struct({
  startMs: Schema.Natural,
  valuesB64: Schema.String,
  silence: Schema.Array(Interval),
});

const PackedSamples = Schema.Struct({
  intro: Schema.optionalKey(PackedFingerprint),
  credits: Schema.optionalKey(PackedFingerprint),
});

const LegacySamples = Schema.Struct({
  intro: Schema.optionalKey(Fingerprint),
  credits: Schema.optionalKey(Fingerprint),
});

type Samples = typeof LegacySamples.Type;

const decodePacked = Schema.decodeUnknownOption(Schema.fromJsonString(PackedSamples));

const decodeLegacy = Schema.decodeUnknownOption(Schema.fromJsonString(LegacySamples));

const StoredRow = Schema.Struct({
  version: Schema.Literals([LEGACY_VERSION, VERSION]),
  samples: Schema.String,
});

const decodeRow = Schema.decodeUnknownOption(StoredRow);

const decodePage = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ ...Revision.fields, id: Schema.Int, version: Schema.Int })),
);

const packFingerprint = (fp: Fingerprint): typeof PackedFingerprint.Type => {
  const bytes = Buffer.allocUnsafe(fp.values.length * 4);

  for (let i = 0; i < fp.values.length; i++) {
    bytes.writeUInt32LE(fp.values[i] ?? 0, i * 4);
  }

  return { startMs: fp.startMs, valuesB64: bytes.toString("base64"), silence: fp.silence };
};

const unpackFingerprint = (packed: typeof PackedFingerprint.Type): Fingerprint | undefined => {
  const bytes = Buffer.from(packed.valuesB64, "base64");

  if (bytes.length % 4 !== 0 || bytes.length > MAX_WORDS * 4) return undefined;

  const count = bytes.length / 4;
  const values = Array.from({ length: count }, (_, i) => bytes.readUInt32LE(i * 4));

  return { startMs: packed.startMs, values, silence: packed.silence };
};

const unpackRow = (row: typeof StoredRow.Type): Option.Option<Samples> => {
  if (row.version === LEGACY_VERSION) return decodeLegacy(row.samples);

  const decoded = decodePacked(row.samples);

  if (Option.isNone(decoded)) return Option.none();

  const intro =
    decoded.value.intro === undefined ? undefined : unpackFingerprint(decoded.value.intro);

  const credits =
    decoded.value.credits === undefined ? undefined : unpackFingerprint(decoded.value.credits);

  if (
    (decoded.value.intro !== undefined && intro === undefined) ||
    (decoded.value.credits !== undefined && credits === undefined)
  ) {
    return Option.none();
  }

  const out: { intro?: Fingerprint; credits?: Fingerprint } = Object.assign(
    {},
    intro === undefined ? undefined : { intro },
    credits === undefined ? undefined : { credits },
  );

  return Option.some(out);
};

const unavailable = () =>
  new JobFailed({ message: "The segment fingerprint cache is unavailable", retry: true });

const cachePath = Effect.gen(function* () {
  const config = yield* MediaConfig.Service;
  const path = yield* Path.Path;
  const directory = path.join(config.dataDir, "segments");

  return { directory, filename: path.join(directory, "fingerprints.sqlite") };
});

// Open only for a bounded read or write with WAL and a busy timeout so concurrent workers never
// block ffmpeg or collide on SQLite locks.
const query = Effect.fnUntraced(function* <A>(run: (db: DatabaseSync) => A) {
  const fs = yield* FileSystem.FileSystem;
  const { directory, filename } = yield* cachePath;

  yield* fs.makeDirectory(directory, { recursive: true }).pipe(Effect.mapError(unavailable));

  return yield* Effect.try({
    try: () => {
      using db = new DatabaseSync(filename);

      db.exec(`PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA busy_timeout = 5000;
        CREATE TABLE IF NOT EXISTS fingerprints (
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
    const find = db.prepare(`SELECT version, samples FROM fingerprints
      WHERE fileId = ? AND sizeBytes = ? AND modifiedAtMs = ? AND durationMs = ? AND version IN (?, ?)`);

    const found = new Map<string, Samples>();

    for (const file of files) {
      const row = find.get(
        file.fileId,
        file.sizeBytes,
        file.modifiedAtMs,
        file.durationMs,
        VERSION,
        LEGACY_VERSION,
      );

      if (row === undefined) continue;

      const parsed = decodeRow(row);

      if (Option.isNone(parsed)) continue;

      const samples = unpackRow(parsed.value);

      if (Option.isSome(samples)) found.set(file.fileId, samples.value);
    }

    return found;
  });

/** Atomically replaces this file's windows. An absent window can be retried independently. */
export const storeFingerprints = (file: Cut, samples: Samples) =>
  query((db) => {
    const packed = Object.assign(
      {},
      samples.intro === undefined ? undefined : { intro: packFingerprint(samples.intro) },
      samples.credits === undefined ? undefined : { credits: packFingerprint(samples.credits) },
    );

    db.prepare(`INSERT OR REPLACE INTO fingerprints
      (fileId, sizeBytes, modifiedAtMs, durationMs, version, samples) VALUES (?, ?, ?, ?, ?, ?)`).run(
      file.fileId,
      file.sizeBytes,
      file.modifiedAtMs,
      file.durationMs,
      VERSION,
      JSON.stringify(packed),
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
      (row.version === VERSION || row.version === LEGACY_VERSION) && keep.has(row.fileId)
        ? []
        : [row.id],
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
