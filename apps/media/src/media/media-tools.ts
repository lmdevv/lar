import { join } from "node:path";

import { Context, Deferred, Duration, Effect, Layer, type Scope, Schema } from "effect";

import * as MediaConfig from "../media-config.ts";
import * as ScopedProcess from "../platform/scoped-process.ts";

/** A media tool could not start, or exited unsuccessfully. */
export class MediaToolFailed extends Schema.TaggedError<
  MediaToolFailed,
  { readonly brand: unique symbol }
>()("MediaToolFailed", {
  tool: Schema.Literals(["ffmpeg", "ffprobe"]),
  exitCode: Schema.NullOr(Schema.Int),
  /** The signal that ended it, such as `SIGSEGV`; null when it exited or never started. */
  signal: Schema.NullOr(Schema.String),
  /** Tail of the tool's standard error with absolute paths from its arguments replaced. */
  stderr: Schema.String,
  /**
   * Head of the tool's standard error, paths replaced: where ffmpeg names the part that failed
   * first, which the tail, full of what failed after it, no longer shows.
   */
  stderrHead: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Media tool failed: ${this.tool} exited with ${String(this.exitCode)}: ${this.stderr.trim().slice(-400)}`;
  }
}

interface RunningTool {
  readonly exit: Effect.Effect<void, MediaToolFailed>;
  readonly stderrTail: Effect.Effect<string>;
  readonly suspend: (paused: boolean) => Effect.Effect<void>;
}

interface RunOptions {
  readonly timeout?: Duration.Duration;
}

/**
 * What a timed ffmpeg run cost, by its own clock (`-benchmark`): user and system CPU seconds and
 * wall seconds from the start of transcoding to its end, after the program loaded and opened its
 * input, so neither the machine's start-up nor anything before the first frame counts.
 */
export interface Timed {
  readonly user: number;
  readonly system: number;
  readonly real: number;
}

/** The last of ffmpeg's `bench: utime=…s stime=…s rtime=…s` lines in `text`, if any. */
export const parseBenchmark = (text: string): Timed | undefined => {
  const found = [
    ...text.matchAll(/^bench: utime=([\d.]+)s stime=([\d.]+)s rtime=([\d.]+)s$/gmu),
  ].at(-1);

  return found === undefined
    ? undefined
    : { user: Number(found[1]), system: Number(found[2]), real: Number(found[3]) };
};

/** A running ffmpeg whose file descriptor 3 is a pipe to the server (`pipe:3`). */
interface PipedTool {
  /**
   * The bytes ffmpeg writes to `pipe:3`, in order. ffmpeg waits while nobody reads it, so read it
   * to the end; ending the iteration early closes the pipe.
   */
  readonly output: AsyncIterable<Uint8Array>;
  /** Completes once ffmpeg exited and its pipes closed; fails as `ffmpeg` does. */
  readonly exit: Effect.Effect<void, MediaToolFailed>;
}

/** ffprobe and ffmpeg. */
export interface Interface {
  /**
   * Runs ffprobe to completion and returns its standard output. A run that takes longer than its
   * timeout is killed and fails with `MediaToolFailed` (exit code `null`).
   */
  readonly ffprobe: (
    args: ReadonlyArray<string>,
    options?: RunOptions,
  ) => Effect.Effect<string, MediaToolFailed>;
  /**
   * Runs ffprobe until what it has written to standard output satisfies `enough`, then stops it,
   * or until it exits, and returns that output: ffprobe writes each frame as it decodes it, on 7.1
   * and 9 alike, so a run need not decode past the frame it asks for. Fails as `ffprobe` does when
   * ffprobe exits with an error first, and times out as it does.
   */
  readonly ffprobeUntil: (
    args: ReadonlyArray<string>,
    enough: (stdout: string) => boolean,
    options?: RunOptions,
  ) => Effect.Effect<string, MediaToolFailed>;
  /** Runs ffmpeg to completion and returns its standard output; times out as `ffprobe` does. */
  readonly ffmpeg: (
    args: ReadonlyArray<string>,
    options?: RunOptions,
  ) => Effect.Effect<string, MediaToolFailed>;
  /**
   * Runs ffmpeg to completion at the lowest CPU priority, for background work such as scrub
   * thumbnails that must never slow down playback.
   */
  readonly ffmpegInBackground: (
    args: ReadonlyArray<string>,
    options?: RunOptions,
  ) => Effect.Effect<string, MediaToolFailed>;
  /**
   * Runs ffmpeg to completion at the lowest CPU priority, as `ffmpegInBackground` does, timing it
   * with its `-benchmark` (the log level raised to `info`, where ffmpeg prints the line), and
   * returns what the run cost (`Timed`). Fails as `ffmpeg` does, and when no line was printed.
   */
  readonly ffmpegTimed: (
    args: ReadonlyArray<string>,
    options?: RunOptions,
  ) => Effect.Effect<Timed, MediaToolFailed>;
  /**
   * Runs ffmpeg to completion and returns the start of what it logged to standard error (16 KiB),
   * paths replaced, such as the driver a hardware device opened with or the Vulkan device it picked;
   * times out as `ffprobe` does.
   */
  readonly ffmpegLog: (
    args: ReadonlyArray<string>,
    options?: RunOptions,
  ) => Effect.Effect<string, MediaToolFailed>;
  /**
   * Starts ffmpeg in the current scope. Closing the scope kills it with `SIGKILL` and waits until
   * it has exited; its output is disposable. On Linux it also dies with the server.
   */
  readonly startFfmpeg: (
    args: ReadonlyArray<string>,
  ) => Effect.Effect<RunningTool, MediaToolFailed, Scope.Scope>;
  /**
   * Starts ffmpeg in the current scope with a pipe on file descriptor 3 for a stream it writes
   * there (`pipe:3`), as music's transcodes write theirs. `onStdout` gets standard output piece by
   * piece. Closing the scope kills it with `SIGKILL` and waits until it has exited; on Linux it
   * also dies with the server.
   */
  readonly startFfmpegPiped: (
    args: ReadonlyArray<string>,
    onStdout?: (text: string) => void,
  ) => Effect.Effect<PipedTool, MediaToolFailed, Scope.Scope>;
}

/** The media tools. */
export class Service extends Context.Service<Service, Interface>()("@media/server/MediaTools") {}

const STDERR_TAIL = 4096;

const STDERR_HEAD = 2048;

/**
 * How much of standard error's start `ffmpegLog` returns: enough for a verbose log of opening
 * VA-API, Quick Sync, and a Vulkan device derived from them, as far as the Vulkan device it picked.
 */
const LOG_HEAD = 16_384;

/**
 * Starts a tool so it dies with the server, even by SIGKILL. util-linux `setpriv` sets the
 * parent-death signal, then a shell checks its parent is still the server, since a server that
 * died before the signal was set sends none, and becomes the tool. Each step keeps the pid. The
 * signal follows the thread that spawned the tool: Node spawns from its main thread, which lives
 * as long as the server.
 */
const dyingWithServer = (program: string, args: ReadonlyArray<string>) => [
  "--pdeathsig",
  "KILL",
  "--",
  "/bin/sh",
  "-c",
  '[ "$PPID" = "$1" ] || exit 1; shift; exec "$@"',
  "sh",
  String(process.pid),
  program,
  ...args,
];

/** The absolute paths among a tool's arguments, which its standard error never shows. */
const pathsIn = (args: ReadonlyArray<string>): ReadonlyArray<string> =>
  args.filter((arg) => arg.startsWith("/") && arg.length > 1);

/**
 * Variables ffmpeg and ffprobe may see from the service's own: where programs live, time and
 * locale, where VA-API drivers and the oneVPL runtime are (Quick Sync), and the fonts libass finds
 * (`FONTCONFIG_FILE`, which the NixOS module sets); the service adds where Mesa keeps compiled
 * shaders. Everything else stays out, above all the Convex admin key and the service's
 * credentials, so a crafted file that exploits a decoder finds nothing to steal.
 */
const TOOL_ENVIRONMENT = [
  "PATH",
  "TZ",
  "LANG",
  "LC_ALL",
  "LD_LIBRARY_PATH",
  "LIBVA_DRIVERS_PATH",
  "LIBVA_DRIVER_NAME",
  "ONEVPL_SEARCH_PATH",
  "FONTCONFIG_FILE",
] as const;

/** The environment the tools run with, picked from the service's own. */
export const toolEnvironment = (
  environment: Readonly<Record<string, string | undefined>>,
): Record<string, string> =>
  Object.fromEntries(
    TOOL_ENVIRONMENT.flatMap((name) => {
      const value = environment[name];

      return value === undefined ? [] : [[name, value]];
    }),
  );

/** How much of the data folder Mesa's drivers may fill with the shaders they compile. */
const MESA_SHADER_CACHE_MAX_SIZE = "64M";

const make = Effect.gen(function* () {
  const config = yield* MediaConfig.Service;

  // Mesa's drivers keep the shaders they compile for libplacebo's Vulkan device under the data
  // folder, bounded, so a start skips the driver's compile on a build whose libplacebo keeps no
  // cache of its own (the image's ffmpeg 7.1). Mesa names each entry by its own build and the
  // device, so another driver never reads one.
  const env = {
    ...toolEnvironment(process.env),
    MESA_SHADER_CACHE_DIR: join(config.dataDir, "mesa-shader-cache"),
    MESA_SHADER_CACHE_MAX_SIZE,
  };

  const spawn = Effect.fnUntraced(function* (
    tool: "ffmpeg" | "ffprobe",
    args: ReadonlyArray<string>,
    background: boolean = false,
    piped: {
      readonly onStdout: ((text: string) => void) | undefined;
      readonly output: boolean;
    } | null = null,
    headBytes: number = STDERR_HEAD,
  ) {
    const failed = (
      exitCode: number | null,
      signal: string | null,
      stderr: string,
      stderrHead: string,
      cause: unknown,
    ) => new MediaToolFailed({ tool, exitCode, signal, stderr, stderrHead, cause });

    const program = tool === "ffmpeg" ? config.ffmpegPath : config.ffprobePath;

    const options = {
      env,
      background,
      stderrTail: STDERR_TAIL,
      stderrHead: headBytes,
      stderrRedactions: pathsIn(args),
      stopSignal: "SIGKILL",
      forceKillAfter: "2 seconds",
      output: piped?.output === true,
      onStdout: piped?.onStdout,
    } as const;

    const running = yield* (
      process.platform === "linux"
        ? ScopedProcess.start("setpriv", dyingWithServer(program, args), options)
        : ScopedProcess.start(program, args, options)
    ).pipe(Effect.mapError((cause) => failed(null, null, "", "", cause)));

    const exit = Effect.gen(function* () {
      const { code, signal } = yield* Effect.promise(() => running.exited);

      // A stopped run fails as soon as it is reaped, which is when its slot is released, with
      // whatever it wrote so far.
      if (code === null) {
        return yield* failed(
          null,
          signal,
          running.stderrTail(),
          running.stderrHead(),
          new Error(`${tool} was ended by ${String(signal)}`),
        );
      }

      // Otherwise its output is read to the end first.
      yield* Effect.promise(() => running.closed);

      if (code !== 0) {
        return yield* failed(code, null, running.stderrTail(), running.stderrHead(), null);
      }

      return running.stdout();
    });

    const suspend = (paused: boolean) =>
      Effect.sync(() => {
        running.signal(paused ? "SIGSTOP" : "SIGCONT");
      });

    return {
      exit,
      output: running.output,
      stderrTail: Effect.sync(() => running.stderrTail()),
      stderrHead: Effect.sync(() => running.stderrHead()),
      suspend,
    };
  });

  const runToCompletion = (
    tool: "ffmpeg" | "ffprobe",
    background: boolean,
    read: "stdout" | "stderr" | "stderr-tail" = "stdout",
  ) =>
    Effect.fn(`MediaTools.${tool}`)(function* (
      args: ReadonlyArray<string>,
      options: RunOptions = {},
    ) {
      const running = yield* spawn(
        tool,
        args,
        background,
        null,
        read === "stderr" ? LOG_HEAD : STDERR_HEAD,
      );

      const timeout = options.timeout ?? (background ? undefined : config.probeTimeout);

      const finished =
        read === "stdout"
          ? running.exit
          : running.exit.pipe(
              Effect.andThen(read === "stderr" ? running.stderrHead : running.stderrTail),
            );

      if (timeout === undefined) return yield* finished;

      // Leaving the scope on timeout kills the tool.
      return yield* finished.pipe(
        Effect.timeoutOrElse({
          duration: timeout,
          orElse: () =>
            Effect.fail(
              new MediaToolFailed({
                tool,
                exitCode: null,
                signal: null,
                stderr: `timed out after ${String(Duration.toSeconds(timeout))} seconds`,
                stderrHead: "",
                cause: null,
              }),
            ),
        }),
      );
    }, Effect.scoped);

  const timedTail = runToCompletion("ffmpeg", true, "stderr-tail");

  const ffmpegTimed = Effect.fn("MediaTools.ffmpegTimed")(function* (
    args: ReadonlyArray<string>,
    options: RunOptions = {},
  ) {
    // ffmpeg applies the last level it is given, so each one in `args` is raised.
    const leveled = args.map((arg, index) =>
      index > 0 && ["-v", "-loglevel"].includes(args[index - 1] ?? "") ? "info" : arg,
    );

    const tail = yield* timedTail(["-benchmark", "-v", "info", ...leveled], options);

    const timed = parseBenchmark(tail);

    if (timed === undefined) {
      return yield* new MediaToolFailed({
        tool: "ffmpeg",
        exitCode: 0,
        signal: null,
        stderr: tail,
        stderrHead: "",
        cause: new Error("ffmpeg printed no benchmark line"),
      });
    }

    return timed;
  });

  const ffprobeUntil = Effect.fn("MediaTools.ffprobeUntil")(function* (
    args: ReadonlyArray<string>,
    enough: (stdout: string) => boolean,
    options: RunOptions = {},
  ) {
    const reached = yield* Deferred.make<void>();
    let written = "";

    const running = yield* spawn("ffprobe", args, false, {
      onStdout: (text) => {
        written += text;

        if (enough(written)) Deferred.doneUnsafe(reached, Effect.void);
      },
      output: false,
    });

    const timeout = options.timeout ?? config.probeTimeout;

    // Leaving the scope, once the output is enough, on exit, or on timeout, kills the tool.
    yield* Effect.raceFirst(running.exit, Deferred.await(reached)).pipe(
      Effect.timeoutOrElse({
        duration: timeout,
        orElse: () =>
          Effect.fail(
            new MediaToolFailed({
              tool: "ffprobe",
              exitCode: null,
              signal: null,
              stderr: `timed out after ${String(Duration.toSeconds(timeout))} seconds`,
              stderrHead: "",
              cause: null,
            }),
          ),
      }),
    );

    return written;
  }, Effect.scoped);

  const startFfmpeg = Effect.fn("MediaTools.startFfmpeg")(function* (args: ReadonlyArray<string>) {
    const running = yield* spawn("ffmpeg", args);

    return {
      exit: Effect.asVoid(running.exit),
      stderrTail: running.stderrTail,
      suspend: running.suspend,
    } satisfies RunningTool;
  });

  const startFfmpegPiped = Effect.fn("MediaTools.startFfmpegPiped")(function* (
    args: ReadonlyArray<string>,
    onStdout?: (text: string) => void,
  ) {
    const running = yield* spawn("ffmpeg", args, false, { onStdout, output: true });

    const { output } = running;

    if (output === null) {
      return yield* new MediaToolFailed({
        tool: "ffmpeg",
        exitCode: null,
        signal: null,
        stderr: "",
        stderrHead: "",
        cause: new Error("ffmpeg started without its output pipe"),
      });
    }

    return { output, exit: Effect.asVoid(running.exit) } satisfies PipedTool;
  });

  return Service.of({
    ffprobe: runToCompletion("ffprobe", false),
    ffprobeUntil,
    ffmpeg: runToCompletion("ffmpeg", false),
    ffmpegInBackground: runToCompletion("ffmpeg", true),
    ffmpegTimed,
    ffmpegLog: runToCompletion("ffmpeg", false, "stderr"),
    startFfmpeg,
    startFfmpegPiped,
  });
});

/** Media tools over Node's child processes. */
export const layer: Layer.Layer<Service, never, MediaConfig.Service> = Layer.effect(Service, make);
