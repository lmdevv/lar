/**
 * The server's Lar release, read beside a command, so a run can say which side to update once the
 * command ends: the owner updates the server first, so a CLI is often older than its server.
 */
import { Release, updateFor } from "@lar-media/contracts/release";
import type { CallError } from "@lar-media/sdk/effect";
import { Context, Duration, Effect, Exit, Fiber, Option, Ref, Schema } from "effect";
import type { Scope } from "effect";

import packageJson from "../package.json" with { type: "json" };
import type { Format } from "./invocation";
import { Output } from "./output";

/** How long a finished command waits for the server's release before it ends without it. */
const WAIT = Duration.seconds(1);

const THIS_CLI = Schema.decodeOption(Release)(packageJson.version);

/** Starts reading the server's release beside the command that connected. */
export interface ReleaseRead {
  /** Runs `version` in the background; a run reads it once, so a later start does nothing. */
  readonly start: (version: Effect.Effect<string, CallError>) => Effect.Effect<void>;
  /**
   * Prints the run's warning now instead of when the command ends, for a command that runs until
   * it is stopped (`ReleaseCheck.warn`).
   */
  readonly warn: (format: Format) => Effect.Effect<void, never, Output>;
}

/**
 * Where `connect` starts its read of the server's release. `runCli` provides one per run; the
 * default reads nothing, for code that connects outside a run.
 */
export const ServerReleaseRead = Context.Reference<ReleaseRead>("@lmdevv/lar/ServerReleaseRead", {
  defaultValue: () => ({ start: () => Effect.void, warn: () => Effect.void }),
});

/** A warning for a server whose release doesn't work with this CLI's, as `--format json` prints it. */
interface Warning {
  readonly code: "update_cli" | "update_server";
  readonly message: string;
}

/**
 * The warning for a server at `server`: none while it shares this CLI's minor release
 * (`updateFor`), or while either is not a release.
 */
const releaseWarning = (server: string): Option.Option<Warning> =>
  Option.flatMap(Option.all([THIS_CLI, Schema.decodeOption(Release)(server)]), ([ours, theirs]) => {
    const both = `The server runs Lar ${theirs} and this CLI ${ours}.`;
    const update = updateFor(ours, theirs);

    if (update === "none") return Option.none();

    return Option.some(
      update === "app"
        ? { code: "update_cli", message: `${both} Update the CLI.` }
        : { code: "update_server", message: `${both} Update Lar on the server.` },
    );
  });

/** One run's read of the server's release, and its warning once the command ends. */
export interface ReleaseCheck {
  readonly read: ReleaseRead;
  /**
   * Prints the warning on stderr, one line in `format`, when the read finished within a second of
   * now and named a release that doesn't work with this CLI's. A failed read, or none, prints
   * nothing, and a run prints it at most once.
   */
  readonly warn: (format: Format) => Effect.Effect<void, never, Output>;
}

/** A release check for one run, whose read lives until the current scope closes. */
export const releaseCheck: Effect.Effect<ReleaseCheck, never, Scope.Scope> = Effect.gen(
  function* () {
    const scope = yield* Effect.scope;
    const started = yield* Ref.make(Option.none<Fiber.Fiber<string, CallError>>());

    const start = (version: Effect.Effect<string, CallError>): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (Option.isSome(yield* Ref.get(started))) return;

        yield* Ref.set(started, Option.some(yield* Effect.forkIn(version, scope)));
      });

    const warned = yield* Ref.make(false);

    const warn = (format: Format): Effect.Effect<void, never, Output> =>
      Effect.gen(function* () {
        const fiber = yield* Ref.get(started);

        if (Option.isNone(fiber)) return;

        const read = yield* Fiber.await(fiber.value).pipe(Effect.timeoutOption(WAIT));
        const server = Option.flatMap(read, Exit.getSuccess);
        const warning = Option.flatMap(server, releaseWarning);

        if (Option.isNone(warning) || (yield* Ref.getAndSet(warned, true))) return;

        const output = yield* Output;

        yield* output.err(
          format === "json"
            ? JSON.stringify({ warning: warning.value })
            : `lar: ${warning.value.message}`,
        );
      });

    return { read: { start, warn }, warn };
  },
);
