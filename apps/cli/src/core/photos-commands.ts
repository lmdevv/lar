import { basename } from "node:path";

import { PhotoFile } from "@lar-media/contracts/photo-uploads";
import { photoKindOf } from "@lar-media/contracts/photos";
import { PhotoUploads } from "@lar-media/sdk/effect";
import { Deferred, Effect, Exit, Option, Predicate, Schema, Stream } from "effect";

import { reportOf, UploadsFailed } from "../cli-errors";
import type { CliError } from "../cli-errors";
import { connect } from "../config";
import type { Connection } from "../config";
import { hashFile, infoOf, readRange, walk } from "../files";
import type { Walked } from "../files";
import { textOutcome, usage } from "../invocation";
import type { Invocation } from "../invocation";
import { Output } from "../output";
import type { CoreShortcut } from "./command";
import { coreShortcut } from "./command";

/** Files hashed and sent at once: enough to fill a link with small photos, and easy on a disk. */
const AT_ONCE = 4;

/** The code of a file that is no longer what the server was told of. */
const CHANGED = "changed";

/** A file on this computer could not be read, or is not one the server takes. */
class FileRefused extends Schema.TaggedError<FileRefused, { readonly brand: unique symbol }>()(
  "FileRefused",
  { code: Schema.String, message: Schema.String },
) {}

const unreadable = (cause: unknown, what: "file" | "folder" = "file") =>
  new FileRefused({
    code: "unreadable",
    message:
      cause instanceof Error && "code" in cause
        ? `This ${what} cannot be read (${String(cause.code)})`
        : `This ${what} cannot be read`,
  });

const reading = <A>(read: () => Promise<A>) =>
  Effect.tryPromise({ try: read, catch: (cause) => unreadable(cause) });

/** What became of one file. */
type End =
  | { readonly kind: "uploaded" | "had" | "restored" | "skipped" }
  | { readonly kind: "failed"; readonly code: string; readonly message: string };

const refused = ({ code, message }: FileRefused): End => ({ kind: "failed", code, message });

/** What became of every file, as `--json` prints it. */
interface Summary {
  uploaded: number;
  had: number;
  restored: number;
  skipped: number;
  readonly failed: Array<{
    readonly path: string;
    readonly code: string;
    readonly message: string;
  }>;
}

/**
 * Whether an error is about one file. Any other would meet every file after it: no session, no
 * right to upload, no server, no room on its disk. A conflict is about a file the server is busy
 * with, or a new one that does not fit in the person's limit or beside too many unfinished uploads.
 * The files after it may finish one of those, or be there already.
 */
const isOfOneFile = Predicate.or(
  Predicate.or(Predicate.isTagged("InvalidArgs"), Predicate.isTagged("NotFound")),
  Predicate.isTagged("Conflict"),
);

/** A file as the server is told of it, and as it was on this computer before it was hashed. */
interface Described {
  readonly file: PhotoFile;
  readonly seen: Seen;
}

type Seen = Pick<Awaited<ReturnType<typeof infoOf>>, "bytes" | "modifiedAt">;

/** Fails when the file at `path` is no longer as it was `seen`. */
const unchanged = (path: string, seen: Seen) =>
  reading(() => infoOf(path)).pipe(
    Effect.filterOrFail(
      (now) => now.bytes === seen.bytes && now.modifiedAt === seen.modifiedAt,
      () =>
        new FileRefused({
          code: CHANGED,
          message: "This file changed while it was uploaded; upload it again",
        }),
    ),
  );

/** The file at `path` with its hash. */
const describe = Effect.fnUntraced(function* (
  path: string,
): Effect.fn.Return<Described, FileRefused> {
  const seen = yield* reading(() => infoOf(path));
  const sha256 = yield* reading(() => hashFile(path));

  yield* unchanged(path, seen);

  const file = Schema.decodeOption(PhotoFile)({
    name: basename(path),
    bytes: seen.bytes,
    sha256,
    modifiedAt: Math.max(0, Math.round(seen.modifiedAt)),
  });

  return Option.isSome(file)
    ? { file: file.value, seen }
    : yield* new FileRefused({
        code: "invalid_args",
        message: seen.bytes === 0 ? "This file is empty" : "Lar takes no file with this name",
      });
});

/**
 * Sends one file, unless the vault has it. Each chunk leaves only if the file has not changed since
 * before it was hashed, so the server never gets the last bytes of a file it was not told of. What
 * it got of a file that changed is of no use to anyone, and is given up.
 */
const send = Effect.fnUntraced(function* (
  connection: Connection,
  path: string,
  { file, seen }: Described,
) {
  const server = { url: connection.mediaUrl, bearer: connection.platform.session.accessToken };
  let sending: string | null = null;

  const giveUp = Effect.suspend(() =>
    sending === null ? Effect.void : Effect.ignore(PhotoUploads.cancel(server, sending)),
  );

  return yield* PhotoUploads.upload(
    server,
    file,
    (start, end) =>
      reading(() => readRange(path, start, end)).pipe(Effect.tap(() => unchanged(path, seen))),
    (_bytes, uploadId) =>
      Effect.sync(() => {
        sending = uploadId;
      }),
  ).pipe(
    Effect.tapErrorTag("FileRefused", ({ code }) => (code === CHANGED ? giveUp : Effect.void)),
  );
});

/** The files that `paths` name, or a usage error for a path that is not there. */
const filesAt = Effect.fnUntraced(function* (invocation: Invocation, paths: ReadonlyArray<string>) {
  if (paths.length === 0) {
    return yield* usage(invocation, "photos upload needs a file or a folder");
  }

  const streams = yield* Effect.forEach(paths, (path) =>
    reading(() => infoOf(path)).pipe(
      Effect.mapError((error) => usage(invocation, `${path}: ${error.message}`)),
      Effect.filterOrFail(
        (info) => info.folder || photoKindOf(basename(path)) !== null,
        () => usage(invocation, `${path} is neither a folder nor, by its name, a photo or a video`),
      ),
      Effect.map((info) =>
        info.folder
          ? Stream.orDie(Stream.fromAsyncIterable(walk(path), (cause) => cause))
          : Stream.succeed<Walked>({ path, plain: true }),
      ),
    ),
  );

  return Stream.fromIterable(streams).pipe(Stream.flatMap((files) => files));
});

const count = (number: number, one: string, many: string): string =>
  `${String(number)} ${number === 1 ? one : many}`;

const humanOf = ({ uploaded, had, restored, skipped, failed }: Summary): string =>
  [
    `Uploaded ${count(uploaded, "file", "files")}`,
    ...(had === 0 ? [] : [`${String(had)} already in your vault`]),
    ...(restored === 0 ? [] : [`${String(restored)} back from the trash`]),
    ...(skipped === 0 ? [] : [`${String(skipped)} skipped, not photos or videos by their name`]),
    ...(failed.length === 0 ? [] : [`${String(failed.length)} failed:`]),
    ...failed.map(({ path, message }) => `  ${path}: ${message}`),
  ].join("\n");

const LINES = {
  uploaded: "uploaded",
  had: "already there",
  restored: "back from the trash",
} as const;

const upload = coreShortcut("photos", "upload", {
  does: "adds",
  usage: "<path...> [--json]",
  summary:
    "Upload photos and videos from this computer to your private vault: each path is a file or a folder with everything under it, except hidden files and links; files the vault has are not sent again, one in its trash comes back, one Lar could not read is read again, and an upload that stopped goes on where it was when you run the same command again; prints how many were uploaded, there already, back from the trash, and skipped, and each file that failed with its reason, which makes the exit code 1; it needs the photos:edit scope",
  options: { json: { type: "boolean" } },
  positionals: true,
  run: (invocation) =>
    Effect.gen(function* () {
      const output = yield* Output;
      const files = yield* filesAt(invocation, invocation.tokens.positionals);
      const connection = yield* connect(invocation.target, "required");
      const summary: Summary = { uploaded: 0, had: 0, restored: 0, skipped: 0, failed: [] };

      /** The files being sent, by their hash, since a folder often has a photo twice. */
      const sending = new Map<string, Deferred.Deferred<void>>();

      const sendOnce = Effect.fnUntraced(function* (path: string) {
        const described = yield* describe(path);
        const key = described.file.sha256 ?? path;

        // One at a time, so the vault has the first by the time it is asked about the next.
        for (let twin = sending.get(key); twin !== undefined; twin = sending.get(key)) {
          yield* Deferred.await(twin);
        }

        const ended = Deferred.makeUnsafe<void>();

        sending.set(key, ended);

        const done = yield* send(connection, path, described).pipe(
          Effect.ensuring(
            Effect.suspend(() => {
              sending.delete(key);

              return Deferred.succeed(ended, undefined);
            }),
          ),
        );

        return { kind: done.restored ? "restored" : done.had ? "had" : "uploaded" } as const;
      });

      const endOf = (path: string): Effect.Effect<End, CliError> =>
        sendOnce(path).pipe(
          Effect.catchTag("FileRefused", (error) => Effect.succeed(refused(error))),
          connection.signedIn,
          Effect.catchIf(isOfOneFile, (error) =>
            Effect.succeed({ kind: "failed" as const, ...reportOf(error) }),
          ),
        );

      const settled = yield* files.pipe(
        Stream.mapEffect(
          (file) =>
            ("unread" in file
              ? Effect.succeed<End>(refused(unreadable(file.unread, "folder")))
              : file.plain && photoKindOf(basename(file.path)) !== null
                ? endOf(file.path)
                : Effect.succeed<End>({ kind: "skipped" })
            ).pipe(Effect.map((end) => ({ path: file.path, end }))),
          { concurrency: AT_ONCE, unordered: true },
        ),
        Stream.runForEach(({ path, end }) => {
          if (end.kind === "failed") {
            summary.failed.push({ path, code: end.code, message: end.message });
          } else {
            summary[end.kind] += 1;
          }

          return invocation.format === "json" || end.kind === "skipped"
            ? Effect.void
            : output.err(`${path}: ${end.kind === "failed" ? end.message : LINES[end.kind]}`);
        }),
        Effect.exit,
      );

      const failed =
        Exit.isFailure(settled) || summary.failed.length === 0
          ? settled
          : Exit.fail(
              new UploadsFailed({
                message: `${count(summary.failed.length, "file was", "files were")} not uploaded`,
              }),
            );

      if (Exit.isSuccess(failed)) return textOutcome({ ...summary }, humanOf(summary));

      yield* output.out(
        invocation.format === "json" ? JSON.stringify(summary, null, 2) : humanOf(summary),
      );

      return yield* Effect.failCause(failed.cause);
    }),
});

/** The hand-written commands of `lar photos`. */
export const photosCommands: ReadonlyArray<CoreShortcut> = [upload];
