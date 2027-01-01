import { createHash, randomBytes } from "node:crypto";

import type { MediaFileId, PlaybackSessionId } from "@lar-media/contracts/ids";
import {
  DownloadPreparing,
  DownloadReady,
  type FileResolverUnavailable,
  type InsufficientTranscodeSpace,
  type MediaFileNotFound,
  type PlaybackSessionEnded,
  type PlaybackTokenInvalid,
  type PrepareDownloadRequest,
  type PrepareDownloadResponse,
  TranscodeFailed,
  UnsupportedPlayback,
} from "@lar-media/contracts/media-playback";
import { PERSONAL_TICKET_MAX_MS } from "@lar-media/contracts/ticket";
import {
  Cause,
  Clock,
  Context,
  Data,
  Duration,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Path,
  Ref,
  Schedule,
  Semaphore,
} from "effect";

import * as MediaConfig from "../media-config.ts";
import * as MediaTools from "../media/media-tools.ts";
import { MediaToolFailed } from "../media/media-tools.ts";
import * as FileResolver from "../playback/file-resolver.ts";
import { type CheckedMediaFile, resolveInsideRoots } from "../playback/file-resolver.ts";
import { sourceScope } from "../playback/capability-inventory.ts";
import { AudioPlan, encodeIntent, VideoPlan } from "../playback/playback-decision.ts";
import * as TranscodeCapabilities from "../playback/transcode-capabilities.ts";
import { sourceOf } from "../playback/video-pipeline.ts";
import { subtitleViews } from "../playback/playback-negotiator.ts";
import * as PlaybackToken from "../playback/playback-grants.ts";
import type { PlaybackGrant } from "../playback/playback-grants.ts";
import * as TranscodeSpace from "../playback/transcode-space.ts";
import { mp4CommandArgs } from "../playback/transcode-command.ts";
import { decideDownload, downloadClient, DownloadPlan } from "./download-plan.ts";

type PrepareError =
  | PlaybackTokenInvalid
  | PlaybackSessionEnded
  | MediaFileNotFound
  | FileResolverUnavailable
  | UnsupportedPlayback
  | InsufficientTranscodeSpace
  | TranscodeFailed;

/** Prepares downloads and finds the MP4s it wrote. */
export interface Interface {
  /**
   * Where the download of the token's file stands, with URLs under `base`, the address the client
   * reached; starts writing its MP4 when needed.
   */
  readonly prepare: (
    request: PrepareDownloadRequest,
    base: string,
  ) => Effect.Effect<PrepareDownloadResponse, PrepareError>;
  /** The finished MP4 `name` (`<key>.mp4`) of `fileId`, or none. */
  readonly output: (fileId: MediaFileId, name: string) => Effect.Effect<Option.Option<string>>;
}

/** The downloads service. */
export class Service extends Context.Service<Service, Interface>()("@lar-media/server/Downloads") {}

const KEEP_UNUSED = Duration.hours(6);

const ABANDONED_AFTER = Duration.millis(PERSONAL_TICKET_MAX_MS);

/** How long a download waits for abandoned ffmpegs to exit: one stuck on a dead disk never does. */
const STOP_WAIT = Duration.seconds(3);

const STALLED_AFTER = Duration.minutes(10);

const FAILED_COOLDOWN = Duration.minutes(10);

const SWEEP_EVERY = Duration.minutes(1);

const PROGRESS_TAIL_BYTES = 4096;

const PROGRESS_EVERY = Duration.seconds(1);

const MOST_PROGRESS = 0.99;

const OUTPUT_NAME = /^([a-f0-9]{24})\.mp4$/u;

class Mp4Stalled extends Data.TaggedError("Mp4Stalled") {}

type JobState = Data.TaggedEnum<{
  Queued: {};
  Running: {};
  Finished: { readonly sizeBytes: number };
  Failed: { readonly error: TranscodeFailed; readonly at: number };
}>;

const JobState = Data.taggedEnum<JobState>();

type Mp4Plan = Extract<DownloadPlan, { _tag: "Mp4" }>;

interface Job {
  readonly key: string;
  readonly name: string;
  readonly fileId: MediaFileId;
  readonly output: string;
  /** What the job writes, as planned when it was queued. */
  readonly plan: Mp4Plan;
  readonly progress: Ref.Ref<number>;
  readonly state: Ref.Ref<JobState>;
  readonly lastUsed: Ref.Ref<number>;
  readonly writer: Ref.Ref<Option.Option<Fiber.Fiber<void>>>;
  /**
   * Who waits for the MP4, until it settles: each download (`PlaybackGrant.sessionId`) with the
   * fiber that takes it off once its device no longer wants the file.
   */
  readonly waiting: Map<PlaybackSessionId, Fiber.Fiber<void>>;
}

/** The last `out_time_us` in ffmpeg's `-progress` output, in seconds. */
export const progressSeconds = (text: string): number | undefined => {
  const matches = [...text.matchAll(/^out_time_us=(\d+)$/gmu)];
  const last = matches.at(-1)?.[1];

  return last === undefined ? undefined : Number(last) / 1_000_000;
};

/**
 * A download's identity: the file as it is on disk and what was asked of it. Never the plan, which
 * moves with capability evidence, so an identical poll finds the job the first one queued.
 */
const keyOf = (file: CheckedMediaFile, request: PrepareDownloadRequest): string =>
  createHash("sha256")
    .update(
      JSON.stringify([
        file.fileId,
        file.sizeBytes,
        file.modifiedAtMs,
        request.quality,
        request.audioStreamIndex ?? null,
        request.capabilities,
      ]),
    )
    .digest("hex")
    .slice(0, 24);

const make = Effect.gen(function* () {
  const config = yield* MediaConfig.Service;
  const verifier = yield* PlaybackToken.Service;
  const resolver = yield* FileResolver.Service;
  const capabilities = yield* TranscodeCapabilities.Service;
  const tools = yield* MediaTools.Service;
  const space = yield* TranscodeSpace.Service;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scope = yield* Effect.scope;
  const jobs = yield* Ref.make<ReadonlyMap<string, Job>>(new Map());
  const queue = yield* Semaphore.make(1);
  // Who waits for which job changes one step at a time, so a download never joins a job that is
  // being abandoned because its last one left.
  const turn = yield* Semaphore.make(1);
  // Abandoned MP4s whose ffmpeg has yet to exit, which still hold their space.
  const stopping = new Set<Fiber.Fiber<void>>();
  const root = path.join(config.transcodeDir, "downloads");

  const forget = (job: Job) =>
    Ref.update(jobs, (current) => {
      if (current.get(job.key) !== job) return current;
      const next = new Map(current);
      next.delete(job.key);

      return next;
    });

  const touch = (job: Job) =>
    Clock.currentTimeMillis.pipe(Effect.flatMap((now) => Ref.set(job.lastUsed, now)));

  const unsettled = (job: Job) =>
    Ref.get(job.state).pipe(
      Effect.map((state) => JobState.$is("Queued")(state) || JobState.$is("Running")(state)),
    );

  /** Ends every watch on who waits for `job`, once it settled or was abandoned. */
  const release = (job: Job) =>
    Effect.suspend(() => {
      const watches = [...job.waiting.values()];

      job.waiting.clear();

      return Fiber.interruptAll(watches);
    });

  const write = (job: Job, file: CheckedMediaFile) => {
    const plan = job.plan;
    const part = `${job.output}.part`;
    const progress = `${job.output}.progress`;
    const video = file.probe.video;
    const audioIndex = AudioPlan.$is("None")(plan.audio) ? undefined : plan.audio.index;
    const duration = Math.max(1, file.probe.durationSeconds);

    // ffmpeg appends to the file for the whole run; only its end holds the latest report.
    const readTail = Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* fs.open(progress);
        const size = Number((yield* handle.stat).size);
        const start = Math.max(0, size - PROGRESS_TAIL_BYTES);
        const bytes = yield* handle.readAlloc(size - start, { position: BigInt(start) });

        return Option.match(bytes, {
          onNone: () => "",
          onSome: (read) => new TextDecoder().decode(read),
        });
      }),
    );

    const run = Effect.gen(function* () {
      yield* Ref.set(job.state, JobState.Running());
      yield* space.reserve(job.name, plan.estimatedBytes);
      yield* fs.makeDirectory(path.dirname(job.output), { recursive: true });

      const written = yield* Ref.make(0);
      const advancedAt = yield* Ref.make(yield* Clock.currentTimeMillis);

      const readProgress = readTail.pipe(
        Effect.map(progressSeconds),
        Effect.flatMap((seconds) =>
          Effect.gen(function* () {
            if (seconds === undefined || seconds <= (yield* Ref.get(written))) return;
            yield* Ref.set(written, seconds);
            yield* Ref.set(advancedAt, yield* Clock.currentTimeMillis);
            yield* Ref.set(job.progress, Math.min(MOST_PROGRESS, seconds / duration));
          }),
        ),
        Effect.ignore,
      );

      const watchdog = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;

        // At the end, `+faststart` rewrites the file and reports no further time.
        if ((yield* Ref.get(written)) >= duration - 1) return false;

        return now - (yield* Ref.get(advancedAt)) > Duration.toMillis(STALLED_AFTER);
      }).pipe(
        Effect.repeat({ schedule: Schedule.spaced(PROGRESS_EVERY), until: (stalled) => stalled }),
        Effect.andThen(Effect.fail(new Mp4Stalled())),
      );

      yield* readProgress.pipe(
        Effect.repeat(Schedule.spaced(PROGRESS_EVERY)),
        Effect.delay(PROGRESS_EVERY),
        Effect.forkScoped,
      );

      const ffmpeg = tools.ffmpegInBackground(
        mp4CommandArgs({
          input: file.path,
          videoIndex: video?.index ?? 0,
          videoCodec: video?.codec ?? "",
          video: plan.video,
          audio: plan.audio,
          audioCodec: file.probe.audio.find((track) => track.index === audioIndex)?.codec ?? "",
          output: part,
          progress,
        }),
      );

      yield* Effect.raceFirst(ffmpeg, watchdog);
      yield* fs.rename(part, job.output);
      const info = yield* fs.stat(job.output);

      yield* Ref.set(job.state, JobState.Finished({ sizeBytes: Number(info.size) }));
    }).pipe(Effect.scoped);

    const cleanup = <E>(exit: Exit.Exit<void, E>) =>
      Effect.gen(function* () {
        yield* fs.remove(progress).pipe(Effect.ignore);

        if (Exit.isSuccess(exit)) return;
        yield* fs.remove(part).pipe(Effect.ignore);

        if (Cause.hasInterrupts(exit.cause)) return;
        const failure = Cause.squash(exit.cause);
        const error = new TranscodeFailed({ streamId: job.name, mode: plan.mode, reason: "other" });

        // The code and how ffmpeg ended, never its text: retained logs reach admin clients.
        yield* Effect.logWarning("Downloads.mp4_failed").pipe(
          Effect.annotateLogs({
            fileId: job.fileId,
            mode: plan.mode,
            reason: error.reason,
            exitCode: failure instanceof MediaToolFailed ? failure.exitCode : null,
            signal: failure instanceof MediaToolFailed ? failure.signal : null,
          }),
        );

        yield* Ref.set(job.state, JobState.Failed({ error, at: yield* Clock.currentTimeMillis }));
        yield* touch(job);
      });

    return queue
      .withPermits(1)(run.pipe(Effect.onExit(cleanup), Effect.ensuring(space.release(job.name))))
      .pipe(Effect.ignore, Effect.ensuring(release(job)));
  };

  const abandon = Effect.fnUntraced(function* (job: Job, reason: "unwanted" | "replaced" | "idle") {
    yield* forget(job);
    yield* release(job);
    yield* Effect.logInfo("Downloads.mp4_abandoned").pipe(
      Effect.annotateLogs({ fileId: job.fileId, reason }),
    );

    const writer = yield* Ref.get(job.writer);

    // Apart from this fiber: ffmpeg may take seconds to stop, and polls wait for the turn it holds.
    // The writer may have renamed its MP4 already, which no job names any more.
    if (Option.isSome(writer)) {
      const stop = yield* Fiber.interrupt(writer.value).pipe(
        Effect.andThen(fs.remove(job.output).pipe(Effect.ignore)),
        Effect.forkIn(scope),
      );

      stopping.add(stop);
      stop.addObserver(() => stopping.delete(stop));
    }
  });

  /** Takes a download off `job`, which is abandoned once its last one leaves. */
  const leave = Effect.fnUntraced(function* (
    job: Job,
    download: PlaybackSessionId,
    reason: "unwanted" | "replaced",
  ) {
    if (!job.waiting.delete(download) || job.waiting.size > 0) return;

    if (yield* unsettled(job)) yield* abandon(job, reason);
  });

  /** Takes a download off every job but `next`: it waits for the MP4 it last asked for. */
  const leaveOthers = Effect.fnUntraced(function* (
    download: PlaybackSessionId,
    next: Job | undefined,
  ) {
    for (const job of (yield* Ref.get(jobs)).values()) {
      const watch = job.waiting.get(download);

      if (job === next || watch === undefined) continue;
      yield* leave(job, download, "replaced");
      yield* Fiber.interrupt(watch);
    }
  }, Effect.uninterruptible);

  const waitFor = Effect.fnUntraced(function* (job: Job, grant: PlaybackGrant) {
    if (job.waiting.has(grant.sessionId) || !(yield* unsettled(job))) return;

    const watch = yield* (grant.unwanted ?? Effect.never).pipe(
      Effect.andThen(turn.withPermits(1)(leave(job, grant.sessionId, "unwanted"))),
      Effect.interruptible,
      Effect.forkIn(scope),
    );

    job.waiting.set(grant.sessionId, watch);

    // A job that settled meanwhile released the watches it had then, not this one.
    if (!(yield* unsettled(job))) yield* release(job);
  });

  const jobFor = Effect.fnUntraced(function* (key: string, file: CheckedMediaFile, plan: Mp4Plan) {
    const known = yield* Ref.get(jobs);
    const existing = known.get(key);

    if (existing !== undefined) return existing;

    const queued = yield* Effect.filter(known.values(), (job) =>
      Ref.get(job.state).pipe(Effect.map(JobState.$is("Queued"))),
    );

    yield* space.check(
      queued.reduce((total, job) => total + job.plan.estimatedBytes, plan.estimatedBytes),
    );

    const name = randomBytes(12).toString("hex");

    const fresh: Job = {
      key,
      name,
      fileId: file.fileId,
      output: path.join(root, file.fileId, `${name}.mp4`),
      plan,
      progress: yield* Ref.make(0),
      state: yield* Ref.make<JobState>(JobState.Queued()),
      lastUsed: yield* Ref.make(yield* Clock.currentTimeMillis),
      writer: yield* Ref.make(Option.none<Fiber.Fiber<void>>()),
      waiting: new Map(),
    };

    yield* Ref.update(jobs, (current) => new Map(current).set(key, fresh));

    const fiber = yield* write(fresh, file).pipe(Effect.interruptible, Effect.forkIn(scope));

    yield* Ref.set(fresh.writer, Option.some(fiber));

    return fresh;
  });

  /**
   * Puts a download on the job under `key`, queueing that job when there is none. It leaves its
   * other jobs first, and waits for abandoned ones to stop before it is refused for want of space,
   * so an MP4 nobody waits for never takes the room of one somebody does.
   */
  const join = (grant: PlaybackGrant, key: string, file: CheckedMediaFile, plan: Mp4Plan) => {
    const attempt = Effect.gen(function* () {
      yield* leaveOthers(grant.sessionId, (yield* Ref.get(jobs)).get(key));
      const job = yield* jobFor(key, file, plan);

      yield* waitFor(job, grant);
      yield* touch(job);

      return job;
    }).pipe(Effect.uninterruptible, turn.withPermits(1));

    return attempt.pipe(
      Effect.catchTag("InsufficientTranscodeSpace", () =>
        Effect.suspend(() => Fiber.awaitAll([...stopping])).pipe(
          Effect.timeoutOption(STOP_WAIT),
          Effect.andThen(attempt),
        ),
      ),
    );
  };

  /** What `request` downloads of `file`, by what the CPU may use for it now. */
  const planFor = Effect.fnUntraced(function* (
    file: CheckedMediaFile,
    request: PrepareDownloadRequest,
  ) {
    const source = file.probe.video;

    const intent =
      source === undefined
        ? undefined
        : encodeIntent(file.probe, source, downloadClient(request.capabilities), {
            quality: undefined,
          });

    // Downloads encode on the CPU, so the build listing settles what they need without a probe.
    const known =
      source === undefined || intent === undefined
        ? { domains: [], verified: new Set<never>(), excluded: new Set<never>() }
        : yield* capabilities.current({
            scope: sourceScope(file.fileId, file.sizeBytes, file.modifiedAtMs, source.index),
            path: file.path,
            stream: source.index,
            source: sourceOf(source),
            intent,
            excluded: new Set(),
          });

    return decideDownload(file.probe, request.capabilities, request.quality, {
      audioIndex: request.audioStreamIndex,
      capabilities: known,
      sizeBytes: file.sizeBytes,
    });
  });

  /**
   * The job queued under `key`, unless it failed and its cooldown has passed: that one is forgotten,
   * so the download is planned and written again.
   */
  const queuedUnder = Effect.fnUntraced(function* (key: string) {
    const found = (yield* Ref.get(jobs)).get(key);

    if (found === undefined) return undefined;
    const state = yield* Ref.get(found.state);
    const now = yield* Clock.currentTimeMillis;

    if (!JobState.$is("Failed")(state) || now - state.at < Duration.toMillis(FAILED_COOLDOWN)) {
      return found;
    }

    yield* forget(found);

    return undefined;
  });

  const prepare = Effect.fn("Downloads.prepare")(function* (
    request: PrepareDownloadRequest,
    base: string,
  ) {
    const grant = yield* verifier.verify(request.token, PlaybackToken.DOWNLOAD);

    const file = yield* resolveInsideRoots(grant.fileId, { sidecars: true }).pipe(
      Effect.provideService(FileResolver.Service, resolver),
      Effect.provideService(MediaConfig.Service, config),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );

    yield* Effect.annotateCurrentSpan({ fileId: grant.fileId, sessionId: grant.sessionId });

    // A poll the job's own request repeats answers from that job, whatever evidence arrived since.
    const key = keyOf(file, request);
    const queued = yield* queuedUnder(key);
    const plan = queued?.plan ?? (yield* planFor(file, request));
    const video = file.probe.video;

    if (DownloadPlan.$is("Unsupported")(plan) || video === undefined) {
      return yield* new UnsupportedPlayback({
        reason: DownloadPlan.$is("Unsupported")(plan) ? plan.reason : "no-video-stream",
      });
    }

    const subtitles = () =>
      subtitleViews(file, base, request.token, verifier.withToken).flatMap((view) =>
        view.url === undefined ? [] : [{ ...view, url: view.url }],
      );

    const sourceVideo = {
      codec: video.codec,
      width: video.width,
      height: video.height,
      dynamicRange: video.dynamicRange,
    };

    const audioOf = (index: number | undefined, converted: boolean) => {
      const track = file.probe.audio.find((candidate) => candidate.index === index);

      return track === undefined
        ? undefined
        : {
            streamIndex: track.index,
            codec: converted ? "aac" : track.codec,
            channels: converted ? 2 : track.channels,
          };
    };

    if (DownloadPlan.$is("Original")(plan)) {
      yield* turn.withPermits(1)(leaveOthers(grant.sessionId, undefined));
      const defaultAudio = file.probe.audio.find((track) => track.default) ?? file.probe.audio[0];

      return DownloadReady.make({
        durationSeconds: file.probe.durationSeconds,
        subtitles: subtitles(),
        expiresAt: grant.expiresAt,
        mode: "direct",
        url: verifier.withToken(`${base}/media/direct/${grant.fileId}`, request.token),
        sizeBytes: file.sizeBytes,
        container: file.probe.container,
        video: sourceVideo,
        audio: audioOf(defaultAudio?.index, false),
      });
    }

    const job = yield* join(grant, key, file, plan);
    const state = yield* Ref.get(job.state);

    if (JobState.$is("Failed")(state)) return yield* state.error;

    if (!JobState.$is("Finished")(state)) {
      return DownloadPreparing.make({
        progress: yield* Ref.get(job.progress),
        estimatedBytes: job.plan.estimatedBytes,
      });
    }

    return DownloadReady.make({
      durationSeconds: file.probe.durationSeconds,
      subtitles: subtitles(),
      expiresAt: grant.expiresAt,
      mode: job.plan.mode,
      url: verifier.withToken(
        `${base}/media/downloads/${grant.fileId}/${job.name}.mp4`,
        request.token,
      ),
      sizeBytes: state.sizeBytes,
      container: "mp4",
      video: VideoPlan.$match(job.plan.video, {
        Copy: () => sourceVideo,
        Encode: ({ output }) => ({
          codec: output.codec,
          width: output.width,
          height: output.height,
          dynamicRange: output.dynamicRange,
        }),
      }),
      audio: AudioPlan.$match(job.plan.audio, {
        None: () => undefined,
        Copy: ({ index }) => audioOf(index, false),
        Aac: ({ index }) => audioOf(index, true),
      }),
    });
  });

  const output = Effect.fn("Downloads.output")(function* (fileId: MediaFileId, name: string) {
    const wanted = OUTPUT_NAME.exec(name)?.[1];

    const job =
      wanted === undefined
        ? undefined
        : [...(yield* Ref.get(jobs)).values()].find((candidate) => candidate.name === wanted);

    if (job?.fileId !== fileId || !JobState.$is("Finished")(yield* Ref.get(job.state))) {
      return Option.none<string>();
    }

    yield* touch(job);

    return Option.some(job.output);
  });

  const sweep = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;

    for (const job of (yield* Ref.get(jobs)).values()) {
      const idle = now - (yield* Ref.get(job.lastUsed));

      if (yield* unsettled(job)) {
        if (idle > Duration.toMillis(ABANDONED_AFTER)) yield* abandon(job, "idle");
      } else if (idle > Duration.toMillis(KEEP_UNUSED)) {
        yield* forget(job);
        yield* fs.remove(job.output).pipe(Effect.ignore);
      }
    }
  });

  yield* sweep.pipe(
    turn.withPermits(1),
    Effect.repeat(Schedule.spaced(SWEEP_EVERY)),
    Effect.delay(SWEEP_EVERY),
    Effect.forkScoped,
  );

  return Service.of({ prepare, output });
});

/** Downloads over the media tools, the file resolver, and the token verifier. */
export const layer: Layer.Layer<
  Service,
  never,
  | MediaConfig.Service
  | PlaybackToken.Service
  | FileResolver.Service
  | TranscodeCapabilities.Service
  | MediaTools.Service
  | TranscodeSpace.Service
  | FileSystem.FileSystem
  | Path.Path
> = Layer.effect(Service, make);
