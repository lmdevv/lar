import { join } from "node:path";

import { Context, Deferred, Duration, Effect, Layer, type Scope, Schema } from "effect";

import * as MediaConfig from "../media-config.ts";
import * as ScopedProcess from "../platform/scoped-process.ts";

/** The programs the server runs on media files. */
export const Tool = Schema.Literals(["ffmpeg", "ffprobe", "exiftool", "heif-dec", "heif-info"]);

/** One of the programs the server runs on media files. */
export type Tool = typeof Tool.Type;

/** A media tool could not start, or exited unsuccessfully. */
export class MediaToolFailed extends Schema.TaggedError<
  MediaToolFailed,
  { readonly brand: unique symbol }
>()("MediaToolFailed", {
  tool: Tool,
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

/** What a run on a photo may use. Photos come from anyone who may upload, so every run is bounded. */
interface PhotoRunOptions {
  readonly timeout: Duration.Duration;
  /**
   * The most memory the tool may allocate, in KiB. On Linux the kernel refuses it more, which ends
   * the run as a failure; elsewhere there is no limit.
   */
  readonly memoryKib: number;
  /** The folder the tool runs in, for one that cannot be given every absolute path. */
  readonly folder?: string;
}

/** What a tool that ran to completion printed. */
interface ToolOutput {
  readonly stdout: string;
  /** The end of standard error, without the paths among the tool's arguments. */
  readonly stderr: string;
}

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

/** The media tools: ffprobe and ffmpeg, and exiftool, heif-dec, and heif-info for photos. */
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
    options?: { readonly background?: boolean },
  ) => Effect.Effect<PipedTool, MediaToolFailed, Scope.Scope>;
  /**
   * Runs one of the tools on a photo to completion, at the lowest CPU priority, and returns what it
   * printed; times out as `ffprobe` does. A run that prints more than 4 MiB is killed and fails, so
   * a crafted file cannot fill the server's memory through its tags. exiftool exiting 1 is no
   * failure here, as it does so when it read all but some of its files. It also does when a file
   * ran it out of memory, and then prints nothing of the files it did read, so a caller must look
   * for each file in what it printed.
   */
  readonly photoTool: (
    tool: Tool,
    args: ReadonlyArray<string>,
    options: PhotoRunOptions,
  ) => Effect.Effect<ToolOutput, MediaToolFailed>;
}

/** The media tools. */
export class Service extends Context.Service<Service, Interface>()(
  "@lar-media/server/MediaTools",
) {}

const STDERR_TAIL = 4096;

const STDERR_HEAD = 2048;

/** The most characters of standard output `photoTool` takes. */
const PHOTO_OUTPUT_LIMIT = 4 * 1024 * 1024;

/**
 * How much of standard error's start `ffmpegLog` returns: enough for a verbose log of opening
 * VA-API, Quick Sync, and a Vulkan device derived from them, as far as the Vulkan device it picked.
 */
const LOG_HEAD = 16_384;

/** How the shell that starts a tool exits when it could not set the run up. */
const SETUP_FAILED = 125;

/** How that shell exits without the tool: not set up, not executable, or not found. */
export const NOT_RUN: ReadonlySet<number> = new Set([SETUP_FAILED, 126, 127]);

/**
 * Starts a tool so it dies with the server, even by SIGKILL. util-linux `setpriv` sets the
 * parent-death signal, then a shell checks its parent is still the server, since a server that
 * died before the signal was set sends none, and becomes the tool. Each step keeps the pid. The
 * signal follows the thread that spawned the tool: Node spawns from its main thread, which lives
 * as long as the server. `memoryKib` limits the memory the tool may allocate (`RLIMIT_DATA`).
 */
const dyingWithServer = (
  program: string,
  args: ReadonlyArray<string>,
  memoryKib: number | undefined,
) => [
  "--pdeathsig",
  "KILL",
  "--",
  "/bin/sh",
  "-c",
  `[ "$PPID" = "$1" ] || exit ${String(SETUP_FAILED)}; shift; ${memoryKib === undefined ? "" : `ulimit -d ${String(memoryKib)} || exit ${String(SETUP_FAILED)}; `}exec "$@"`,
  "sh",
  String(process.pid),
  program,
  ...args,
];

/** The absolute paths among a tool's arguments, which its standard error never shows. */
const pathsIn = (args: ReadonlyArray<string>): ReadonlyArray<string> =>
  args.filter((arg) => arg.startsWith("/") && arg.length > 1);

/**
 * Variables the tools may see from the service's own: where programs live, time and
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

  const inherited = toolEnvironment(process.env);

  // FFmpeg takes an ordinal. With a UUID, CUDA presents that one card as device zero.
  if (config.cudaDevice.startsWith("GPU-")) inherited["CUDA_VISIBLE_DEVICES"] = config.cudaDevice;

  const env = {
    ...inherited,
    CUDA_DEVICE_ORDER: "PCI_BUS_ID",
    // The tool has no HOME. CUDA creates this directory to reuse compiled filters across runs.
    CUDA_CACHE_PATH: join(config.dataDir, "cuda-cache"),
    // Mesa's drivers keep the shaders they compile for libplacebo's Vulkan device under the data
    // folder, bounded, so a start skips the driver's compile on a build whose libplacebo keeps no
    // cache of its own (the image's ffmpeg 7.1). Mesa names each entry by its own build and the
    // device, so another driver never reads one.
    MESA_SHADER_CACHE_DIR: join(config.dataDir, "mesa-shader-cache"),
    MESA_SHADER_CACHE_MAX_SIZE,
  };

  const programs = {
    ffmpeg: config.ffmpegPath,
    ffprobe: config.ffprobePath,
    exiftool: "exiftool",
    "heif-dec": "heif-dec",
    "heif-info": "heif-info",
  } satisfies Record<Tool, string>;

  const spawn = Effect.fnUntraced(function* (
    tool: Tool,
    args: ReadonlyArray<string>,
    background: boolean = false,
    piped: {
      readonly onStdout: ((text: string) => void) | undefined;
      readonly output: boolean;
    } | null = null,
    headBytes: number = STDERR_HEAD,
    photo?: PhotoRunOptions,
  ) {
    const failed = (
      exitCode: number | null,
      signal: string | null,
      stderr: string,
      stderrHead: string,
      cause: unknown,
    ) => new MediaToolFailed({ tool, exitCode, signal, stderr, stderrHead, cause });

    const program = programs[tool];

    const options = {
      env,
      cwd: photo?.folder,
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
        ? ScopedProcess.start("setpriv", dyingWithServer(program, args, photo?.memoryKib), options)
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

      if (code !== 0 && !(tool === "exiftool" && code === 1)) {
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

  const timedOut = (tool: Tool, timeout: Duration.Duration) =>
    new MediaToolFailed({
      tool,
      exitCode: null,
      signal: null,
      stderr: `timed out after ${String(Duration.toSeconds(timeout))} seconds`,
      stderrHead: "",
      cause: null,
    });

  const runToCompletion = (
    tool: "ffmpeg" | "ffprobe",
    background: boolean,
    read: "stdout" | "stderr" = "stdout",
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
        read === "stdout" ? running.exit : running.exit.pipe(Effect.andThen(running.stderrHead));

      if (timeout === undefined) return yield* finished;

      // Leaving the scope on timeout kills the tool.
      return yield* finished.pipe(
        Effect.timeoutOrElse({
          duration: timeout,
          orElse: () => Effect.fail(timedOut(tool, timeout)),
        }),
      );
    }, Effect.scoped);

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
        orElse: () => Effect.fail(timedOut("ffprobe", timeout)),
      }),
    );

    return written;
  }, Effect.scoped);

  const photoTool = Effect.fn("MediaTools.photoTool")(function* (
    tool: Tool,
    args: ReadonlyArray<string>,
    options: PhotoRunOptions,
  ) {
    const overflowed = yield* Deferred.make<void, MediaToolFailed>();
    let written = "";

    const running = yield* spawn(
      tool,
      args,
      true,
      {
        onStdout: (text) => {
          if (written.length + text.length <= PHOTO_OUTPUT_LIMIT) {
            written += text;

            return;
          }

          Deferred.doneUnsafe(
            overflowed,
            Effect.fail(
              new MediaToolFailed({
                tool,
                exitCode: null,
                signal: null,
                stderr: `printed more than ${String(PHOTO_OUTPUT_LIMIT)} characters`,
                stderrHead: "",
                cause: null,
              }),
            ),
          );
        },
        output: false,
      },
      STDERR_HEAD,
      options,
    );

    // Leaving the scope, on exit, on too much output, or on timeout, kills the tool.
    yield* Effect.raceFirst(running.exit, Deferred.await(overflowed)).pipe(
      Effect.timeoutOrElse({
        duration: options.timeout,
        orElse: () => Effect.fail(timedOut(tool, options.timeout)),
      }),
    );

    return { stdout: written, stderr: yield* running.stderrTail };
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
    options?: { readonly background?: boolean },
  ) {
    const running = yield* spawn("ffmpeg", args, options?.background === true, {
      onStdout,
      output: true,
    });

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
    ffmpegLog: runToCompletion("ffmpeg", false, "stderr"),
    startFfmpeg,
    startFfmpegPiped,
    photoTool,
  });
});

/** Media tools over Node's child processes. */
export const layer: Layer.Layer<Service, never, MediaConfig.Service> = Layer.effect(Service, make);
