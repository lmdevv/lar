/**
 * The capability service: what this ffmpeg build does on this machine, found through real ffmpeg
 * and kept in memory for the life of the process (ADS-388). At start, in the background, it reads
 * the build's listings and each configured GPU device's identity, then probes every generated-clip
 * variant of that device's rows, one at a time at the lowest CPU priority. A negotiation waits for
 * the build's listings under a bound of their own, then probes the unknown keys its cheapest chain
 * would use under one budget, ahead of that warmup, real sources where no clip stands in, and then
 * plans once from a snapshot. After a failed run it
 * re-probes the suspects: a reproduced failure quarantines that one key; a run ffmpeg ended by its
 * own decision whose suspects its probes run past keeps that source from those GPU rows for a day;
 * a crash signal that nothing reproduces, and running out of time, decide nothing. The failed
 * stream keeps off every row involved, a CPU row included, while no file is ever kept from a CPU
 * row (the inventory's `exclude`).
 * A probe that crashes ffmpeg counts as a reproduced failure: its key is quarantined and probed
 * again when the quarantine ends.
 * A listing proves the CPU's rows, which touch no device; it never proves a GPU row. A listing
 * that fails is read again at the next need, and the CPU's rows stay unknown meanwhile.
 * What the CPU sustains, which a software encode is offered within, is read from the figures saved
 * for this CPU, build, and measurement once the build is known; after the warmup's probes, a server
 * that measures and has none measures it (`cpu-measurement.ts`), and keeps what it measured only if
 * other processes left the machine idle meanwhile, else tries again later.
 */
import { randomUUID } from "node:crypto";

import {
  type Cause,
  Clock,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Path,
  Record,
  Ref,
  Result,
  Schema,
  type Scope,
  Semaphore,
} from "effect";

import * as MediaConfig from "../media-config.ts";
import * as MediaTools from "../media/media-tools.ts";
import * as Inventory from "./capability-inventory.ts";
import * as CpuCapacity from "./cpu-capacity.ts";
import * as CpuMeasurement from "./cpu-measurement.ts";
import {
  CLIP_FRAMES,
  clipFileName,
  PROBE_CLIPS,
  PROBE_SCRIPT,
  readbackPixelFormat,
  readbackVerdict,
} from "./probe-clips.ts";
import {
  attribute,
  Attribution,
  CRASH_SIGNALS,
  Diagnosis,
  type LogOwners,
  type RunFailure,
} from "./transcode-recovery.ts";
import {
  candidateKeys,
  type CapabilitySnapshot,
  DOMAINS,
  type DomainBinding,
  GPU_PREFERENCE,
  planVideo,
  ProbeInput,
  type ProbePlan,
  probedSteps,
  probeFor,
  Rejection,
  sourceProbeFor,
  type Step,
  VIDEO_OPS,
  type VideoIntent,
  type VideoPipeline,
} from "./video-pipeline.ts";
import { probeCommandArgs, probedFrames, vulkanDeviceArgs } from "./video-render.ts";
import {
  type BuildFeature,
  type CapabilityKey,
  type ClipName,
  type Domain,
  encoderFormat,
  type GpuDomain,
  type ImplId,
  implOf,
  LISTED_FORMATS,
  SHADER_CACHE_OPTION,
  SHADER_CACHE_NAMES,
  shaderCacheFiles,
  shaderCacheName,
  type SourceVideo,
} from "./video-ops.ts";

/** One source's question: what planning may use for it. */
export interface Request {
  readonly scope: Inventory.SourceScope;
  /** The file, for probes that read it. */
  readonly path: string;
  readonly stream: number;
  readonly source: SourceVideo;
  readonly intent: VideoIntent;
  /** Rows the asking stream keeps off. */
  readonly excluded: ReadonlySet<ImplId>;
}

/** A run that failed, and how its log reads back to its steps. */
export interface FailedRun {
  readonly request: Request;
  readonly pipeline: VideoPipeline;
  readonly owners: LogOwners;
  readonly failure: RunFailure;
}

/** What this ffmpeg build does on this machine. */
export interface Interface {
  /**
   * What planning may use for `request` now, without probing or waiting for a device: the build
   * listing settles the CPU's rows at once, and only devices already identified are bound.
   */
  readonly current: (request: Request) => Effect.Effect<CapabilitySnapshot>;
  /**
   * Waits for the devices' identities and probes the unknown keys the cheapest chain for
   * `request` would use, all within the negotiation budget, then answers what planning may use.
   * A device or a key still unknown at the deadline stays out.
   */
  readonly resolve: (request: Request) => Effect.Effect<CapabilitySnapshot>;
  /**
   * Re-probes what a failed run points at, within five seconds, records what that shows, and
   * answers it. A failure that is not about video changes nothing.
   */
  readonly diagnose: (failed: FailedRun) => Effect.Effect<Diagnosis>;
  /** Everything known: the build, the devices, and each key's evidence. */
  readonly inventory: Effect.Effect<Inventory.Inventory>;
  /** The first configured GPU domain with a verified encoder, which new encodes prefer. */
  readonly hardwareEncoder: Effect.Effect<GpuDomain | undefined>;
}

/** The capability service. */
export class Service extends Context.Service<Service, Interface>()(
  "@media/server/TranscodeCapabilities",
) {}

/** The longest one probe runs before it is killed and proves nothing. */
export const ProbeTimeout = Context.Reference<Duration.Duration>(
  "@media/server/TranscodeCapabilities/ProbeTimeout",
  { defaultValue: () => Duration.seconds(5) },
);

/** How long a negotiation waits, in all, for the probes its chain needs. */
export const NegotiationBudget = Context.Reference<Duration.Duration>(
  "@media/server/TranscodeCapabilities/NegotiationBudget",
  { defaultValue: () => Duration.seconds(3) },
);

/**
 * How long a negotiation waits for the build's listings, which prove the CPU's rows: the chain any
 * source can be encoded with. It is a bound of its own, outside `NegotiationBudget`, so a machine
 * slow enough that the listings outlast the probe budget still offers the CPU chain at its first
 * negotiation, and the budget then counts from when they answered.
 */
export const ListingWait = Context.Reference<Duration.Duration>(
  "@media/server/TranscodeCapabilities/ListingWait",
  { defaultValue: () => Duration.seconds(20) },
);

/** How long a diagnosis re-probes a failed run's suspects, in all, before the rest stay undecided. */
export const DiagnosisBudget = Context.Reference<Duration.Duration>(
  "@media/server/TranscodeCapabilities/DiagnosisBudget",
  { defaultValue: () => Duration.seconds(5) },
);

/**
 * Whether the warmup measures what the CPU sustains (`cpu-measurement.ts`), which a software encode
 * is then offered within; figures saved for this CPU and build are read either way. Off unless the
 * server's composition turns it on, so a service built for a test measures nothing.
 */
export const MeasuresCpu = Context.Reference<boolean>(
  "@media/server/TranscodeCapabilities/MeasuresCpu",
  { defaultValue: () => false },
);

/** Quarantines on one device this close together make the service open the device again. */
const DEVICE_CHECK_WINDOW_MS = 60_000;

/** How far a probe's missing prerequisites are followed. */
const MOST_PREREQUISITES = 4;

/** What a probe showed. */
interface Probed {
  readonly outcome: Inventory.ProbeOutcome;
  readonly detail: string;
  readonly millis: number;
  /** Why a chain on Vulkan was refused without running, when it was. */
  readonly vulkan?: Inventory.VulkanRefusal;
}

/** Why a generated clip cannot be used, as its latest make found. */
interface ClipUnusable {
  readonly code: Inventory.ClipFailure;
  readonly detail: string;
}

type Priority = "warmup" | "demand";

/** The key a step exercises, the domain it runs in, and what it needs from the build. */
type Target = Pick<Step, "on" | "needs"> & { readonly key: CapabilityKey };

/** What a shell that could not run ffmpeg exits with: not executable, or not found. */
const NOT_RUN: ReadonlySet<number> = new Set([126, 127]);

const DEVICE_FAILED =
  /Device creation failed|for option 'init_hw_device'|Failed to (?:open|initialise) VAAPI/u;

/**
 * The Vulkan device ffmpeg opened, as it logs it at the verbose level:
 * `Device 0 selected: Intel(R) Arc(tm) A380 Graphics (DG2) (discrete) (0x56a5)`.
 */
const VULKAN_SELECTED = /Device \d+ selected: (.+) \((\w+)\) \(0x[0-9a-f]+\)/u;

/** The Vulkan device types a GPU row may run on; a CPU (`software`), virtual, or unknown one fails. */
const GPU_VULKAN: ReadonlySet<string> = new Set(["discrete", "integrated"]);

/**
 * Why the Vulkan device a check's `log` names cannot run a GPU row, or undefined when it is a GPU:
 * ffmpeg's derivation from the render node's device falls back to its first device when the node
 * gives it neither a PCI id nor a known vendor, and that can be a software one such as llvmpipe.
 * `failed` says why the check itself failed, when it did; a device it named first still decides.
 */
const vulkanRefusal = (
  log: string,
  failed: string | undefined,
): { readonly code: Inventory.VulkanRefusal; readonly detail: string } | undefined => {
  const selected = VULKAN_SELECTED.exec(log);

  if (selected === null) {
    return {
      code: "vulkan-missing",
      detail:
        failed === undefined
          ? "ffmpeg named no Vulkan device"
          : `the Vulkan device check failed: ${failed}`,
    };
  }

  const [, name = "", type = ""] = selected;

  if (!GPU_VULKAN.has(type)) {
    const article = /^[aeiou]/u.test(type) ? "an" : "a";

    return { code: "vulkan-not-gpu", detail: `Vulkan opened ${name}, ${article} ${type} device` };
  }

  return failed === undefined
    ? undefined
    : { code: "vulkan-missing", detail: `the Vulkan device check failed: ${failed}` };
};

/** Every generated clip's name. */
const CLIP_NAMES: ReadonlyArray<ClipName> = Record.keys(PROBE_CLIPS);

/** How long a clip's temporary file is left to the service writing it before a start removes it. */
const PART_KEEP_MS = 10 * 60_000;

/** What ffmpeg writes when a signal, not the stage, ended it. */
const ENDED_BY_SIGNAL = /received signal \d+|system signals, hard exiting/u;

/**
 * The userspace driver a device check's log names, such as `Intel iHD driver for Intel(R) Gen
 * Graphics - 26.3.5`, without the empty `()` some builds print after the version.
 */
const userDriverOf = (log: string): string | undefined =>
  /driver: (.+?)\.?$/mu
    .exec(log)?.[1]
    ?.replace(/\s*\(\)$/u, "")
    .trim();

/** The first line ffmpeg itself wrote, past libva's informational lines. */
const firstLine = (text: string): string =>
  (
    text
      .trim()
      .split("\n")
      .find((line) => !line.startsWith("libva info:")) ?? ""
  ).slice(0, 200);

/** The last line of `text`, where ffmpeg says why it gave up, as `firstLine` caps it. */
const lastLine = (text: string): string => (text.trim().split("\n").at(-1) ?? "").slice(0, 200);

/**
 * What one probe run proves, decided here alone. It passed when ffmpeg exited 0 and frames came
 * out. It was rejected when ffmpeg ran and refused by its own decision, exiting non-zero with an
 * error it wrote. It crashed when SIGSEGV, SIGBUS, SIGILL, SIGABRT, or SIGFPE killed it: a driver
 * can crash in a fraction of runs only (iHD's H.264 encoder on a small-BAR Arc A380), so a crash
 * sets the key aside for a while rather than refusing it. Anything else proves nothing: a clean
 * exit without frames, a stop by any other signal or ffmpeg's exit on one, a shell that could not
 * run ffmpeg (126, 127), a spawn error, a timeout, or a device that would not open.
 */
const probeOutcome = (
  result: Result.Result<string, MediaTools.MediaToolFailed>,
): Inventory.ProbeOutcome => {
  if (Result.isSuccess(result)) return probedFrames(result.success) > 0 ? "passed" : "inconclusive";
  const { signal, exitCode, stderrHead } = result.failure;

  if (signal !== null) return CRASH_SIGNALS.has(signal) ? "crashed" : "inconclusive";

  if (exitCode === null || NOT_RUN.has(exitCode)) return "inconclusive";

  return firstLine(stderrHead) === "" ||
    ENDED_BY_SIGNAL.test(stderrHead) ||
    DEVICE_FAILED.test(stderrHead)
    ? "inconclusive"
    : "rejected";
};

/**
 * Every component a build listing shows: codecs ffmpeg decodes, decoders, encoders, filters,
 * hardware accelerations, the libplacebo options a row reads when present (`placebo`, the filter's
 * help, empty without it), and the pixel formats each of `LISTED_FORMATS` supports (its help,
 * empty without it).
 */
const featuresOf = (
  codecs: string,
  filters: string,
  hwaccels: string,
  placebo: string,
  encoderHelps: ReadonlyArray<readonly [encoder: string, help: string]>,
): ReadonlySet<BuildFeature> => {
  const features = new Set<BuildFeature>();

  if (/^\s+shader_cache\s/mu.test(placebo)) features.add(SHADER_CACHE_OPTION);

  for (const [encoder, help] of encoderHelps) {
    const formats = /Supported pixel formats:([^\n]*)/u.exec(help)?.[1]?.trim().split(/\s+/u);

    for (const format of formats ?? []) features.add(encoderFormat(encoder, format));
  }

  for (const line of codecs.split("\n")) {
    const codec = /^ ([D.])([E.])[VAS.D.][I.][L.][S.]\s+(\S+)\s/u.exec(line);

    if (codec !== null) {
      const [, decodes, encodes, name = ""] = codec;
      const decoders = /\(decoders: ([^)]*)\)/u.exec(line)?.[1]?.trim().split(/\s+/u);
      const encoders = /\(encoders: ([^)]*)\)/u.exec(line)?.[1]?.trim().split(/\s+/u);

      if (decodes === "D") {
        features.add(`decodes:${name}`);

        for (const decoder of decoders ?? [name]) features.add(`decoder:${decoder}`);
      }

      if (encodes === "E") {
        for (const encoder of encoders ?? [name]) features.add(`encoder:${encoder}`);
      }
    }
  }

  for (const line of filters.split("\n")) {
    const name = /^ \S{2,3}\s+(\S+)\s+\S*->\S*/u.exec(line)?.[1];

    if (name !== undefined) features.add(`filter:${name}`);
  }

  for (const line of hwaccels.split("\n").slice(1)) {
    const name = line.trim();

    if (name !== "") features.add(`hwaccel:${name}`);
  }

  return features;
};

/**
 * The probe that would prove `target`: a generated clip's, unless `sourceOnly`, else the asking
 * source's first second for a decoder; undefined when neither exercises it.
 */
const plannedProbe = (
  target: Target,
  snapshot: CapabilitySnapshot,
  request: Request | undefined,
  sourceOnly: boolean,
):
  | {
      readonly plan: Result.Result<ProbePlan, Rejection>;
      readonly scope: Inventory.SourceScope | undefined;
    }
  | undefined => {
  const generated = sourceOnly ? undefined : probeFor(target.key, snapshot);

  if (generated !== undefined) return { plan: generated, scope: undefined };

  if (request === undefined) return undefined;
  const fromSource = sourceProbeFor(target.key, request.source, snapshot);

  return fromSource === undefined ? undefined : { plan: fromSource, scope: request.scope };
};

/** When nobody waits on a probe; warmup takes a turn only then. */
interface Demand {
  readonly waiting: number;
  readonly idle: Deferred.Deferred<void>;
}

/** Runs some shared work under `name`, or waits for the run already under way. */
type Shared<K, A> = (
  name: K,
  work: Effect.Effect<Option.Option<A>>,
  keep: boolean,
) => Effect.Effect<Option.Option<A>>;

/**
 * Work every caller of one name shares: one run at a time, forked in `scope`, so a caller that
 * stops waiting, as at a negotiation's deadline, leaves it running for the others. A run's value
 * stays for later callers when `keep`; a run that answers none, fails, or is interrupted leaves
 * nothing behind, and the next caller starts it again.
 */
const sharing = <K, A>(scope: Scope.Scope): Effect.Effect<Shared<K, A>> =>
  Effect.map(
    Ref.make<ReadonlyMap<K, Deferred.Deferred<Option.Option<A>>>>(new Map()),
    (runs): Shared<K, A> =>
      (name, work, keep) =>
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const fresh = yield* Deferred.make<Option.Option<A>>();

            const running = yield* Ref.modify(runs, (known) => {
              const existing = known.get(name);

              return existing === undefined
                ? ([undefined, new Map(known).set(name, fresh)] as const)
                : ([existing, known] as const);
            });

            if (running !== undefined) return yield* restore(Deferred.await(running));

            const settle = (result: Option.Option<A>) =>
              Ref.update(runs, (known) => {
                if ((keep && Option.isSome(result)) || known.get(name) !== fresh) return known;
                const next = new Map(known);
                next.delete(name);

                return next;
              }).pipe(Effect.andThen(Deferred.succeed(fresh, result)));

            yield* work.pipe(
              Effect.onExit((exit) => settle(Exit.isSuccess(exit) ? exit.value : Option.none())),
              Effect.forkIn(scope),
            );

            return yield* restore(Deferred.await(fresh));
          }),
        ),
  );

/** The CPU and the build's version figures are keyed by, and the figures saved under that key. */
interface SavedCpu {
  readonly cpu: CpuCapacity.CpuIdentity;
  readonly version: string;
  readonly kept: Option.Option<CpuCapacity.Figures>;
}

/** Logs that reading or measuring what the CPU sustains failed; software encodes stay as offered. */
const cpuFailed = (cause: Cause.Cause<unknown>) =>
  Effect.logWarning("TranscodeCapabilities.cpu_measurement_failed", cause);

/** The source frame rates `cpuKnown` logs each encode's height at: film, NTSC video, and its double. */
const LOGGED_RATES = [24_000 / 1001, 30_000 / 1001, 60_000 / 1001] as const;

/** The encodes `cpuKnown` logs: each software encoder, and 10-bit HEVC. */
const LOGGED_ENCODES = [
  ["h264", "h264", 8],
  ["hevc", "hevc", 8],
  ["hevc10", "hevc", 10],
  ["av1", "av1", 8],
] as const;

/**
 * Logs what the CPU is known to sustain and where the figures came from: each encode's height at
 * each of `LOGGED_RATES`, such as `hevc 1080/1080/720`.
 */
const cpuKnown = (figures: CpuCapacity.Figures, source: "saved" | "measured") =>
  Effect.logInfo("TranscodeCapabilities.cpu_known").pipe(
    Effect.annotateLogs({
      source,
      cpus: figures.cpus,
      rates: LOGGED_RATES.map((rate) => rate.toFixed(3)).join("/"),
      heights: LOGGED_ENCODES.map(
        ([name, codec, depth]) =>
          `${name} ${LOGGED_RATES.map((rate) => String(CpuCapacity.cpuEncodeHeight(figures, codec, rate, depth) ?? "none")).join("/")}`,
      ).join(", "),
    }),
  );

/**
 * How long after a measurement that other processes kept busy, or that ran out of time, the next
 * is tried, at first: ten minutes unless a test asks for less.
 */
export const MeasureAgainAfter = Context.Reference<Duration.Duration>(
  "@media/server/TranscodeCapabilities/MeasureAgainAfter",
  { defaultValue: () => Duration.minutes(10) },
);

/** The longest wait between tries, each wait twice the one before. */
const LOADED_RETRY_MAX = Duration.hours(6);

/** How long a whole measurement may take; one that takes longer counts as taken beside others. */
const MEASUREMENT_LIMIT = Duration.minutes(30);

const make = Effect.gen(function* () {
  const config = yield* MediaConfig.Service;
  const tools = yield* MediaTools.Service;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const probeTimeout = yield* ProbeTimeout;
  const budget = yield* NegotiationBudget;
  const listingWait = yield* ListingWait;
  const diagnosisBudget = yield* DiagnosisBudget;
  const measuresCpu = yield* MeasuresCpu;
  const measureAgainAfter = yield* MeasureAgainAfter;
  const scope = yield* Effect.scope;
  const inventory = yield* Ref.make(Inventory.empty);
  const refusalsLogged = yield* Ref.make<ReadonlySet<CapabilityKey>>(new Set());
  const queue = yield* Semaphore.make(1);
  const probes = yield* sharing<string, never>(scope);
  const clips = yield* sharing<ClipName, string>(scope);
  const unusableClips = yield* Ref.make<ReadonlyMap<ClipName, ClipUnusable>>(new Map());
  const identified = yield* Deferred.make<void>();
  const builds = yield* sharing<"build", Inventory.BuildIdentity>(scope);
  const idle = yield* Deferred.make<void>();
  const demand = yield* Ref.make<Demand>({ waiting: 0, idle });
  const clipFolder = path.join(config.dataDir, "transcode-probes");

  // What a probe writes for itself, its subtitle script and its picture read back, is the
  // service's alone: another service on the same data folder cannot read it half-written.
  const scratch = yield* fs.makeTempDirectoryScoped({ prefix: "media-probes-" }).pipe(Effect.orDie);

  yield* Deferred.succeed(idle, undefined);

  const mode = config.hardwareAcceleration;

  const domains: ReadonlyArray<DomainBinding> = GPU_PREFERENCE.filter(
    (domain) => mode === "auto" || domain === mode,
  ).map((domain) => ({ domain, device: DOMAINS[domain].device(config) }));

  const bound = (domain: Domain): DomainBinding | undefined =>
    domains.find((binding) => binding.domain === domain);

  /** Domains whose device ffmpeg opened. */
  const opened = Effect.gen(function* () {
    const devices = (yield* Ref.get(inventory)).devices;

    return domains.filter((binding) => devices.get(binding.domain)?.opened === true);
  });

  const now = Clock.currentTimeMillis;

  /** A snapshot of shared evidence that probes assemble their chains from. */
  const probeSnapshot = Effect.gen(function* () {
    return Inventory.snapshot(yield* Ref.get(inventory), undefined, yield* now, domains, new Set());
  });

  const update = (change: (known: Inventory.Inventory) => Inventory.Inventory) =>
    Ref.update(inventory, change);

  const readTrimmed = (file: string) =>
    fs.readFileString(file).pipe(
      Effect.map((text) => text.trim()),
      Effect.option,
    );

  const identifyDevice = Effect.fnUntraced(function* (binding: DomainBinding) {
    const device = path.join("/sys/class/drm", path.basename(binding.device), "device");
    const vendor = yield* readTrimmed(path.join(device, "vendor"));
    const model = yield* readTrimmed(path.join(device, "device"));
    const revision = yield* readTrimmed(path.join(device, "revision"));

    const kernelDriver = yield* fs.readLink(path.join(device, "driver")).pipe(
      Effect.map((target) => path.basename(target)),
      Effect.option,
    );

    const log = yield* tools
      .ffmpegLog(
        [
          "-hide_banner",
          "-nostdin",
          "-v",
          "verbose",
          ...DOMAINS[binding.domain].deviceArgs(binding.device),
          "-f",
          "lavfi",
          "-i",
          "nullsrc=s=64x64:d=0.1",
          "-frames:v",
          "1",
          "-f",
          "null",
          "-",
        ],
        { timeout: probeTimeout },
      )
      .pipe(Effect.result);

    const identity: Inventory.DeviceIdentity = {
      domain: binding.domain,
      node: binding.device,
      opened: Result.isSuccess(log),
      pci:
        Option.isSome(vendor) && Option.isSome(model)
          ? `${vendor.value.replace(/^0x/u, "")}:${model.value.replace(/^0x/u, "")}${Option.match(revision, { onNone: () => "", onSome: (rev) => ` rev ${rev.replace(/^0x/u, "")}` })}`
          : undefined,
      kernelDriver: Option.getOrUndefined(kernelDriver),
      userDriver: Result.isSuccess(log) ? userDriverOf(log.success) : undefined,
      at: yield* now,
    };

    yield* Effect.logInfo("TranscodeCapabilities.device").pipe(
      Effect.annotateLogs({
        domain: identity.domain,
        node: identity.node,
        opened: identity.opened,
        pci: identity.pci,
        kernelDriver: identity.kernelDriver,
        userDriver: identity.userDriver,
      }),
    );

    return identity;
  });

  /**
   * Removes what an earlier version or another build saved and no recipe of build `version` names:
   * clips under any other name, in the clip folder, and libplacebo shader caches of other builds.
   * A clip still being written (a `.part` file younger than `PART_KEEP_MS`) is left to its writer.
   */
  const tidySaved = Effect.fnUntraced(function* (version: string) {
    const current = new Set(CLIP_NAMES.map((clip) => clipFileName(clip, version)));
    const at = yield* now;

    for (const name of yield* fs.readDirectory(clipFolder).pipe(Effect.orElseSucceed(() => []))) {
      if (current.has(name)) continue;
      const file = path.join(clipFolder, name);

      const fresh =
        name.includes(".part.") &&
        (yield* fs.stat(file).pipe(
          Effect.map((info) =>
            Option.match(info.mtime, {
              onNone: () => false,
              onSome: (mtime) => at - mtime.getTime() < PART_KEEP_MS,
            }),
          ),
          Effect.orElseSucceed(() => false),
        ));

      if (!fresh) yield* fs.remove(file, { recursive: true, force: true }).pipe(Effect.ignore);
    }

    const shaders = shaderCacheName(version);

    for (const name of yield* fs
      .readDirectory(config.dataDir)
      .pipe(Effect.orElseSucceed(() => []))) {
      if (SHADER_CACHE_NAMES.test(name) && name !== shaders) {
        yield* fs.remove(path.join(config.dataDir, name), { force: true }).pipe(Effect.ignore);
      }
    }
  });

  /** Reads the build's listings; none when one failed, which records nothing. */
  const listBuild = Effect.gen(function* () {
    const listed = yield* Effect.all([
      tools.ffmpeg(["-hide_banner", "-version"]),
      tools.ffmpeg(["-hide_banner", "-codecs"]),
      tools.ffmpeg(["-hide_banner", "-filters"]),
      tools.ffmpeg(["-hide_banner", "-hwaccels"]),
      // A build without libplacebo has no help for it, which takes nothing from the listing.
      tools
        .ffmpeg(["-hide_banner", "-h", "filter=libplacebo"])
        .pipe(Effect.orElseSucceed(() => "")),
      Effect.forEach(LISTED_FORMATS, (encoder) =>
        tools.ffmpeg(["-hide_banner", "-h", `encoder=${encoder}`]).pipe(
          Effect.map((help) => [encoder, help] as const),
          Effect.orElseSucceed(() => [encoder, ""] as const),
        ),
      ),
    ]).pipe(Effect.result);

    if (Result.isFailure(listed)) {
      yield* Effect.logWarning("TranscodeCapabilities.listing_failed", listed.failure);

      return Option.none<Inventory.BuildIdentity>();
    }

    const [version, codecs, filters, hwaccels, placebo, encoderHelps] = listed.success;

    const build: Inventory.BuildIdentity = {
      version: firstLine(version),
      kernel: Option.getOrElse(yield* readTrimmed("/proc/sys/kernel/osrelease"), () => ""),
      features: featuresOf(codecs, filters, hwaccels, placebo, encoderHelps),
      at: yield* now,
    };

    // Before anything can use a clip or a shader cache, what no recipe of this build names goes.
    yield* tidySaved(build.version);
    yield* update((known) => Inventory.withBuild(known, build));

    if (domains.length > 0) {
      yield* Effect.logDebug("TranscodeCapabilities.build").pipe(
        Effect.annotateLogs({
          version: build.version,
          kernel: build.kernel,
          features: build.features.size,
        }),
      );
    }

    return Option.some(build);
  });

  /** Reads the build's listings unless a reading worked; one that failed is read again here. */
  const knowBuild = Effect.gen(function* () {
    if (Option.isSome((yield* Ref.get(inventory)).build)) return;
    yield* builds("build", listBuild, false);
  });

  const identifyDevices = Effect.forEach(
    domains,
    (binding) =>
      identifyDevice(binding).pipe(
        Effect.flatMap((identity) => update((known) => Inventory.withDevice(known, identity))),
      ),
    { discard: true },
  ).pipe(Effect.ensuring(Deferred.succeed(identified, undefined)));

  /**
   * Waits for the build's listings, read again if the last reading failed, and the start's device
   * identities, which take well under a second.
   */
  const ready = Effect.andThen(knowBuild, Deferred.await(identified));

  /** Settles `target` from the listing where it can: an absent component, or a CPU row present. */
  const settleFromListing = Effect.fnUntraced(function* (target: Target) {
    const known = yield* Ref.get(inventory);

    if (Option.isNone(known.build)) return false;
    const { features } = known.build.value;
    const needs = [...target.needs, ...(target.on === "cpu" ? [] : DOMAINS[target.on].needs)];
    const missing = needs.find((need) => !features.has(need));
    const capability = Inventory.capabilityOf(known, target.key);
    const at = yield* now;

    if (missing !== undefined) {
      if (capability.status !== "unsupported") {
        yield* update((current) =>
          Inventory.record(
            current,
            target.key,
            Inventory.Evidence.Build({ at, feature: missing, present: false }),
            capability.epoch,
          ),
        );
      }

      return true;
    }

    if (target.on !== "cpu") return false;

    if (capability.status === "unknown") {
      const [first = "filter:null"] = needs;

      yield* update((current) =>
        Inventory.record(
          current,
          target.key,
          Inventory.Evidence.Build({ at, feature: first, present: true }),
          capability.epoch,
        ),
      );
    }

    return true;
  });

  /** How many pictures ffprobe decodes of clip `file`; none when it cannot read it. */
  const clipFrames = (file: string) =>
    tools
      .ffprobe(
        [
          "-v",
          "error",
          "-select_streams",
          "v:0",
          "-count_frames",
          "-show_entries",
          "stream=nb_read_frames",
          "-of",
          "default=nokey=1:noprint_wrappers=1",
          file,
        ],
        { timeout: probeTimeout },
      )
      .pipe(
        Effect.map((count) => (count.trim() === "" ? undefined : Number(count.trim()))),
        Effect.orElseSucceed(() => undefined),
      );

  /** Whether `file` is a whole clip: ffprobe decodes all `CLIP_FRAMES` of its pictures. */
  const wholeClip = (file: string) =>
    Effect.map(clipFrames(file), (count) => count === CLIP_FRAMES);

  /**
   * Notes why clip `clip` cannot be used, for the probes that needed it to record, and logs it
   * once; none, for the make that found it.
   */
  const unusable = (clip: ClipName, code: Inventory.ClipFailure, detail: string) =>
    Ref.update(unusableClips, (known) => new Map(known).set(clip, { code, detail })).pipe(
      Effect.andThen(
        Effect.logWarning("TranscodeCapabilities.clip_unusable").pipe(
          Effect.annotateLogs({ clip, code, detail }),
        ),
      ),
      Effect.as(Option.none<string>()),
    );

  /**
   * Makes generated clip `clip` under its recipe's name (`clipFileName`), or finds it made and
   * whole; none when this build cannot make it now, which it notes (`unusable`). A file under that
   * name that is not whole (cut short, unreadable, or empty) is made again. Each make writes a name
   * of its own and renames it into place once whole, so services sharing the folder never hand
   * each other part of one.
   */
  const makeClip = (clip: ClipName): Effect.Effect<Option.Option<string>> => {
    const made = PROBE_CLIPS[clip];

    return Effect.gen(function* () {
      const build = (yield* Ref.get(inventory)).build;

      if (Option.isNone(build) || !build.value.features.has(made.needs)) {
        return yield* unusable(clip, "clip-not-made", `the build has no ${made.needs}`);
      }

      const file = path.join(clipFolder, clipFileName(clip, build.value.version));

      if (yield* wholeClip(file)) return Option.some(file);
      yield* fs.remove(file, { force: true }).pipe(Effect.ignore);

      const temporary = path.join(clipFolder, `${clip}.${randomUUID()}.part.mkv`);

      yield* fs.makeDirectory(clipFolder, { recursive: true });

      const ran = yield* tools
        .ffmpegInBackground(
          ["-hide_banner", "-nostdin", "-v", "error", "-y", ...made.args, temporary],
          { timeout: Duration.times(probeTimeout, 4) },
        )
        .pipe(Effect.result);

      if (Result.isFailure(ran)) {
        yield* fs.remove(temporary, { force: true }).pipe(Effect.ignore);

        return yield* unusable(
          clip,
          "clip-not-made",
          `ffmpeg could not make it: ${lastLine(ran.failure.stderr)}`,
        );
      }

      const frames = yield* clipFrames(temporary);

      if (frames !== CLIP_FRAMES) {
        yield* fs.remove(temporary, { force: true }).pipe(Effect.ignore);

        return yield* unusable(
          clip,
          "clip-short",
          frames === undefined
            ? "ffprobe read none of its pictures"
            : `ffprobe read ${String(frames)} of its ${String(CLIP_FRAMES)} pictures`,
        );
      }

      yield* fs.rename(temporary, file);

      return Option.some(file);
    }).pipe(
      Effect.catch((error) =>
        unusable(clip, "clip-not-made", `the clip could not be written: ${error.message}`),
      ),
    );
  };

  /**
   * The path of generated clip `clip`, made once in the service's scope: a caller that stops
   * waiting leaves it being made, and only a made clip is kept, so one that failed is tried again.
   */
  const clipOf = (clip: ClipName): Effect.Effect<Option.Option<string>> =>
    clips(clip, makeClip(clip), true);

  /** Holds warmup back while a negotiation or a diagnosis waits on a probe. */
  const asDemand = <A, E>(effect: Effect.Effect<A, E>) =>
    Effect.acquireUseRelease(
      Effect.gen(function* () {
        const next = yield* Deferred.make<void>();

        yield* Ref.update(demand, (current) =>
          current.waiting === 0
            ? { waiting: 1, idle: next }
            : { ...current, waiting: current.waiting + 1 },
        );
      }),
      () => effect,
      () =>
        Ref.modify(
          demand,
          (current) => [current, { ...current, waiting: current.waiting - 1 }] as const,
        ).pipe(
          Effect.flatMap((before) =>
            before.waiting === 1 ? Deferred.succeed(before.idle, undefined) : Effect.void,
          ),
          Effect.asVoid,
        ),
    );

  const waitForIdle = Ref.get(demand).pipe(
    Effect.flatMap((current) => Deferred.await(current.idle)),
  );

  /** Runs `plan` once per required run, one probe at a time, and says what it showed. */
  const runProbe = Effect.fnUntraced(function* (
    plan: ProbePlan,
    request: Request | undefined,
    priority: Priority,
  ) {
    const input = yield* ProbeInput.$match(plan.input, {
      Clip: ({ clip }) =>
        clipOf(clip).pipe(Effect.map(Option.map((file) => ({ file, stream: 0 })))),
      Source: () =>
        Effect.succeed(
          request === undefined
            ? Option.none<{ readonly file: string; readonly stream: number }>()
            : Option.some({ file: request.path, stream: request.stream }),
        ),
    });

    if (Option.isNone(input)) return Option.none<Probed>();

    const script = path.join(scratch, "probe-script.ass");

    const readback =
      plan.readback === undefined
        ? undefined
        : {
            path: path.join(scratch, "readback.raw"),
            pixelFormat: readbackPixelFormat(plan.readback),
          };

    const args = probeCommandArgs(plan.pipeline, plan.input, input.value.file, input.value.stream, {
      // libplacebo's probe compiles the shaders a stream then finds in the same cache.
      files: {
        subtitle: script,
        ...shaderCacheFiles(
          Option.getOrUndefined((yield* Ref.get(inventory)).build),
          config.dataDir,
        ),
      },
      readback,
    });

    const run = priority === "warmup" ? tools.ffmpegInBackground : tools.ffmpeg;
    const started = yield* now;
    let probed: Probed | undefined;
    const vulkan = vulkanDeviceArgs(plan.pipeline);

    // A chain on Vulkan runs only on a GPU's: the device ffmpeg opens decides, not the one asked for.
    if (vulkan !== undefined) {
      const picked = yield* queue.withPermits(1)(
        tools.ffmpegLog(vulkan, { timeout: probeTimeout }).pipe(Effect.result),
      );

      // A check that fails or times out refuses the key too, by the device it named if any.
      const refusal = Result.isSuccess(picked)
        ? vulkanRefusal(picked.success, undefined)
        : vulkanRefusal(
            `${picked.failure.stderrHead}\n${picked.failure.stderr}`,
            lastLine(picked.failure.stderr),
          );

      if (refusal !== undefined) {
        return Option.some<Probed>({
          outcome: "rejected",
          detail: refusal.detail,
          millis: (yield* now) - started,
          vulkan: refusal.code,
        });
      }
    }

    for (let attempt = 0; attempt < plan.runs && probed?.outcome !== "rejected"; attempt += 1) {
      const { result, shown } = yield* queue.withPermits(1)(
        Effect.gen(function* () {
          if (readback !== undefined) yield* fs.remove(readback.path).pipe(Effect.ignore);

          if (plan.readback === "glyph")
            yield* fs.writeFileString(script, PROBE_SCRIPT).pipe(Effect.ignore);
          const ran = yield* run(args, { timeout: probeTimeout }).pipe(Effect.result);

          // A row that ran must also have drawn as it should: the picture read back tells.
          const read =
            plan.readback === undefined || readback === undefined || probeOutcome(ran) !== "passed"
              ? undefined
              : readbackVerdict(
                  plan.readback,
                  yield* fs
                    .readFile(readback.path)
                    .pipe(Effect.orElseSucceed(() => new Uint8Array())),
                  ProbeInput.$match(plan.input, {
                    Clip: ({ clip }): ClipName | undefined => clip,
                    Source: () => undefined,
                  }),
                );

          return { result: ran, shown: read };
        }),
      );

      const outcome = shown?.passed === false ? "rejected" : probeOutcome(result);

      probed = {
        outcome,
        detail: Result.isSuccess(result)
          ? outcome === "passed"
            ? ""
            : shown?.passed === false
              ? `the picture read back is not what the row must draw: ${shown.detail}`
              : "no frames came out"
          : outcome === "crashed"
            ? `ffmpeg died of ${result.failure.signal ?? "a signal"}`
            : firstLine(
                result.failure.stderrHead === ""
                  ? result.failure.stderr
                  : result.failure.stderrHead,
              ),
        millis: (yield* now) - started,
      };

      if (outcome !== "passed") break;
    }

    return Option.fromNullishOr(probed);
  });

  /**
   * Records why `key` cannot be probed while its generated clip `clip` cannot be used and no source
   * proves it, so the key is never unknown for no stated reason: an inconclusive probe with the
   * clip's code, which puts its next try back as any inconclusive probe does.
   */
  const clipUnusableFor = Effect.fnUntraced(function* (key: CapabilityKey, clip: ClipName) {
    const reason = (yield* Ref.get(unusableClips)).get(clip);
    const known = yield* Ref.get(inventory);
    const at = yield* now;

    if (reason === undefined || !Inventory.probeable(known, key, at)) return;

    yield* update((current) =>
      Inventory.record(
        current,
        key,
        Inventory.Evidence.Probe({
          at,
          outcome: "inconclusive",
          source: undefined,
          detail: reason.detail,
          millis: 0,
          clip: reason.code,
        }),
        Inventory.capabilityOf(known, key).epoch,
      ),
    );
  });

  /**
   * The probe to run for `target`: a generated clip's when this build can make the clip, else the
   * asking source's, so a decoder whose clip this build cannot encode is still proven on real
   * files; when neither can run, the clip's failure is the key's evidence.
   */
  const chosenProbe = Effect.fnUntraced(function* (
    target: Target,
    snapshot: CapabilitySnapshot,
    request: Request | undefined,
  ) {
    const planned = plannedProbe(target, snapshot, request, false);

    if (planned === undefined || planned.scope !== undefined || Result.isFailure(planned.plan)) {
      return planned;
    }

    const clip = ProbeInput.$match(planned.plan.success.input, {
      Clip: (input): ClipName | undefined => input.clip,
      Source: () => undefined,
    });

    if (clip === undefined || Option.isSome(yield* clipOf(clip))) return planned;
    const fromSource = plannedProbe(target, snapshot, request, true);

    if (fromSource === undefined) yield* clipUnusableFor(target.key, clip);

    return fromSource;
  });

  /**
   * Makes `target` known if it can: the listing settles what it can, a probe the rest, after the
   * prerequisites its probe needs. Only one probe of a key runs at a time; a second caller waits
   * for the first's result. Evidence counts only under the epoch the probe started in.
   */
  const ensure = (
    target: Target,
    priority: Priority,
    request: Request | undefined,
    depth = 0,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      yield* ready;

      if (yield* settleFromListing(target)) return;
      const binding = target.on === "cpu" ? undefined : bound(target.on);

      if (binding === undefined) return;

      if (!(yield* opened).some((open) => open.domain === binding.domain)) return;
      let planned = yield* chosenProbe(target, yield* probeSnapshot, request);

      if (planned === undefined) return;

      if (
        Result.isFailure(planned.plan) &&
        Rejection.$is("NotVerified")(planned.plan.failure) &&
        depth < MOST_PREREQUISITES
      ) {
        const { key, on, needs } = planned.plan.failure;

        yield* ensure({ key, on, needs }, priority, request, depth + 1);
        planned = yield* chosenProbe(target, yield* probeSnapshot, request);
      }

      if (planned === undefined || Result.isFailure(planned.plan)) return;
      const plan = planned.plan.success;
      const sourceScope = planned.scope;
      const at = yield* now;

      if (!Inventory.probeable(yield* Ref.get(inventory), target.key, at, sourceScope)) return;

      // The probe runs to its end in the service's scope, so a caller that stops waiting for it,
      // as at a negotiation's deadline, still leaves its evidence behind; a second caller of the
      // key waits for the first's run, and one that comes after it finds the key known.
      const probe = Effect.gen(function* () {
        const known = yield* Ref.get(inventory);

        if (!Inventory.probeable(known, target.key, yield* now, sourceScope)) {
          return Option.none();
        }

        const epoch = Inventory.capabilityOf(known, target.key).epoch;

        const probed = yield* runProbe(
          { ...plan, runs: Inventory.runsToVerify(known, target.key, plan.runs) },
          request,
          priority,
        );

        if (Option.isNone(probed)) return Option.none();
        const shown = probed.value;

        yield* update((current) =>
          Inventory.record(
            current,
            target.key,
            Inventory.Evidence.Probe({
              at,
              outcome: shown.outcome,
              source: sourceScope,
              detail: shown.detail,
              millis: shown.millis,
              vulkan: shown.vulkan,
            }),
            epoch,
          ),
        );
        yield* Effect.logDebug("TranscodeCapabilities.probed").pipe(
          Effect.annotateLogs({
            key: target.key,
            outcome: shown.outcome,
            source: sourceScope !== undefined,
            millis: shown.millis,
            detail: shown.detail,
          }),
        );

        // A refusal is the admin's to read once a start: which key, on what, and what it saw.
        const firstRefusal =
          shown.outcome === "rejected" &&
          (yield* Ref.modify(refusalsLogged, (logged) =>
            logged.has(target.key)
              ? ([false, logged] as const)
              : ([true, new Set([...logged, target.key])] as const),
          ));

        if (firstRefusal) {
          const version = Option.match(known.build, {
            onNone: () => "",
            onSome: (build) => build.version,
          });

          yield* Effect.logWarning("TranscodeCapabilities.refused").pipe(
            Effect.annotateLogs({
              key: target.key,
              on: ProbeInput.$match(plan.input, {
                Clip: ({ clip }) => clipFileName(clip, version),
                Source: () => "the asking source",
              }),
              reason: shown.vulkan ?? "refused",
              detail: shown.detail,
            }),
          );
        }

        return Option.none();
      });

      yield* probes(`${target.key}@${sourceScope ?? ""}`, probe, false);
    });

  const targetsOf = (request: Request): ReadonlyMap<CapabilityKey, Step> =>
    candidateKeys(request.source, request.intent, {
      domains,
      verified: new Set(),
      excluded: new Set(),
    });

  const snapshotFor = Effect.fnUntraced(function* (request: Request) {
    return Inventory.snapshot(
      yield* Ref.get(inventory),
      request.scope,
      yield* now,
      yield* opened,
      request.excluded,
    );
  });

  const settleAll = Effect.fnUntraced(function* (targets: ReadonlyMap<CapabilityKey, Step>) {
    for (const [key, step] of targets) {
      yield* settleFromListing({ key, on: step.on, needs: step.needs });
    }
  });

  const knownNow = Effect.fn("TranscodeCapabilities.current")(function* (request: Request) {
    yield* knowBuild;
    yield* settleAll(targetsOf(request));

    return yield* snapshotFor(request);
  });

  const resolve = Effect.fn("TranscodeCapabilities.resolve")(function* (request: Request) {
    // The listings and device identities run in the service's scope. The listings get their own
    // wait, and the probe budget starts once they answer; a device not identified by the deadline
    // is left out of this plan.
    yield* knowBuild.pipe(Effect.timeoutOption(listingWait));
    const deadline = (yield* now) + Duration.toMillis(budget);

    yield* Deferred.await(identified).pipe(Effect.timeoutOption(budget));
    const targets = targetsOf(request);

    yield* settleAll(targets);

    for (let round = 0; round <= targets.size; round += 1) {
      const known = yield* Ref.get(inventory);
      const at = yield* now;
      const snapshot = yield* snapshotFor(request);

      const unknown = [...targets.keys()].filter(
        (key) => !snapshot.verified.has(key) && Inventory.probeable(known, key, at, request.scope),
      );

      if (unknown.length === 0) return snapshot;

      const hopeful = planVideo(request.source, request.intent, {
        ...snapshot,
        verified: new Set([...snapshot.verified, ...unknown]),
      });

      if (Result.isFailure(hopeful)) return snapshot;

      const needed = hopeful.success.pipeline.steps.filter(
        (step) => !snapshot.verified.has(step.capability),
      );

      if (needed.length === 0) return snapshot;
      const left = deadline - at;

      if (left <= 0) return snapshot;

      const settled = yield* asDemand(
        Effect.forEach(
          needed,
          (step) =>
            ensure({ key: step.capability, on: step.on, needs: step.needs }, "demand", request),
          { discard: true },
        ),
      ).pipe(Effect.timeoutOption(Duration.millis(left)));

      if (Option.isNone(settled)) return yield* snapshotFor(request);
    }

    return yield* snapshotFor(request);
  });

  const reopenIfStruck = Effect.fnUntraced(function* (domain: Domain, at: number) {
    const binding = bound(domain);

    if (binding === undefined) return;
    const known = yield* Ref.get(inventory);

    const struck = Inventory.quarantinedSince(known, at - DEVICE_CHECK_WINDOW_MS).filter(
      (key) => VIDEO_OPS.find((entry) => entry.id === implOf(key))?.on === domain,
    );

    if (struck.length < 2) return;
    const before = known.devices.get(binding.domain);
    const identity = yield* identifyDevice(binding);

    const changed =
      !identity.opened ||
      before?.userDriver !== identity.userDriver ||
      before?.pci !== identity.pci ||
      before?.kernelDriver !== identity.kernelDriver;

    yield* update((inventoryNow) => {
      const recorded = Inventory.withDevice(inventoryNow, identity);

      return changed ? Inventory.forget(recorded, domain) : recorded;
    });
    yield* Effect.logWarning("TranscodeCapabilities.device_reopened").pipe(
      Effect.annotateLogs({ domain, opened: identity.opened, changed }),
    );
  });

  const diagnose = Effect.fn("TranscodeCapabilities.diagnose")(function* (failed: FailedRun) {
    const attribution = attribute(failed.pipeline, failed.owners, failed.failure);

    if (Attribution.$is("NotVideo")(attribution))
      return Diagnosis.NotVideo({ reason: attribution.reason });

    const suspects = attribution.suspects.flatMap((index) => {
      const step = failed.pipeline.steps[index];

      return step === undefined ? [] : [step];
    });

    if (suspects.length === 0) return Diagnosis.Unexplained();
    // Each verdict counts under the epoch its key had when the diagnosis began, so diagnoses of
    // one outage that overlap strike once.
    const began = yield* Ref.get(inventory);

    const epochOf = (step: Step): number => Inventory.capabilityOf(began, step.capability).epoch;

    yield* ready;
    const deadline = (yield* now) + Duration.toMillis(diagnosisBudget);
    const passed: Array<Step> = [];
    const undecided: Array<Step> = [];

    for (const step of suspects) {
      const left = deadline - (yield* now);

      // Choosing the probe, which may wait for its clip, counts toward the deadline too.
      const shown = yield* Effect.gen(function* () {
        const planned = yield* chosenProbe(
          { key: step.capability, on: step.on, needs: step.needs },
          yield* probeSnapshot,
          failed.request,
        );

        if (planned === undefined || Result.isFailure(planned.plan)) return Option.none();
        const probed = yield* asDemand(runProbe(planned.plan.success, failed.request, "demand"));

        return Option.map(probed, (result) => ({ result, source: planned.scope }));
      }).pipe(Effect.timeoutOption(Duration.millis(Math.max(0, left))), Effect.map(Option.flatten));

      if (Option.isNone(shown)) {
        undecided.push(step);
      } else {
        const { result, source } = shown.value;
        const outcome = result.outcome;

        if (outcome === "rejected" || outcome === "crashed") {
          const reproducedAt = yield* now;

          yield* update((current) =>
            Inventory.reproduced(
              current,
              step.capability,
              Inventory.Evidence.Probe({
                at: reproducedAt,
                outcome,
                source,
                detail: result.detail,
                millis: result.millis,
              }),
              epochOf(step),
            ),
          );
          yield* Effect.logWarning(
            source === undefined
              ? "TranscodeCapabilities.quarantined"
              : "TranscodeCapabilities.source_reproduced",
          ).pipe(Effect.annotateLogs({ key: step.capability, detail: result.detail }));

          // Only a generated clip's failure speaks for other files; the source's is its own.
          if (source !== undefined) return Diagnosis.Source({ impls: [step.impl] });

          // The device check informs later plans; the failed stream does not wait for it.
          yield* reopenIfStruck(step.on, reproducedAt).pipe(Effect.forkIn(scope));

          return Diagnosis.Capability({ keys: [step.capability], impls: [step.impl] });
        }

        if (outcome === "passed") passed.push(step);
        else undecided.push(step);
      }
    }

    const at = yield* now;
    // A crash signal is no refusal: a driver can crash in a share of runs of a chain that works, so
    // a crash whose suspects ran on generated frames is no verdict, and only the stream keeps off
    // them. A run ffmpeg ended by its own decision says the file is refused there.
    const crashed = failed.failure.signal !== null && CRASH_SIGNALS.has(failed.failure.signal);
    const sourceExcluded = crashed ? [] : passed;
    const unsettled = crashed ? [...passed, ...undecided] : undecided;

    for (const step of sourceExcluded) {
      yield* update((current) =>
        Inventory.notReproduced(current, step.capability, failed.request.scope, at, epochOf(step)),
      );
    }

    yield* Effect.logWarning("TranscodeCapabilities.diagnosed").pipe(
      Effect.annotateLogs({
        named: attribution.named,
        sourceExcluded: sourceExcluded.map((step) => step.impl).join(","),
        undecided: unsettled.map((step) => step.impl).join(","),
      }),
    );

    return unsettled.length > 0
      ? Diagnosis.Undecided({
          impls: suspects.flatMap((step) => (unsettled.includes(step) ? [step.impl] : [])),
        })
      : Diagnosis.Source({ impls: sourceExcluded.map((step) => step.impl) });
  });

  const hardwareEncoder = Effect.gen(function* () {
    const known = yield* Ref.get(inventory);
    const at = yield* now;

    return domains.find((binding) =>
      [...known.capabilities.values()].some(
        (capability) =>
          capability.status === "verified" &&
          !Inventory.isQuarantined(capability, at) &&
          VIDEO_OPS.some(
            (entry) =>
              entry.id === implOf(capability.key) &&
              entry.op === "Encode" &&
              entry.on === binding.domain,
          ),
      ),
    )?.domain;
  });

  const cpuFile = path.join(config.dataDir, "cpu-capacity.json");

  /**
   * The figures saved for this CPU, build, and measurement, recorded for planning, with the CPU and
   * the build's version they are keyed by; none while the build is unknown. Figures of another key
   * are never read.
   */
  const savedCpu = Effect.gen(function* () {
    const build = Option.getOrUndefined((yield* Ref.get(inventory)).build);

    if (build === undefined) return Option.none<SavedCpu>();
    const cpu = yield* CpuMeasurement.identify();
    const key = CpuCapacity.keyOf(CpuMeasurement.recipe, cpu, build.version);

    const saved = yield* fs
      .readFileString(cpuFile)
      .pipe(Effect.flatMap(Schema.decodeEffect(CpuCapacity.StoredFigures)), Effect.option);

    const kept = Option.filter(saved, (figures) => figures.key === key);

    if (Option.isSome(saved) && Option.isNone(kept)) {
      yield* Effect.logInfo("TranscodeCapabilities.cpu_figures_unread").pipe(
        Effect.annotateLogs({ reason: "measured for another CPU, build, or measurement" }),
      );
    }

    if (Option.isSome(kept)) {
      yield* Ref.update(inventory, (current) => Inventory.withCpu(current, kept.value));
      yield* cpuKnown(kept.value, "saved");
    }

    return Option.some<SavedCpu>({ cpu, version: build.version, kept });
  });

  /**
   * Where the service measures (`MeasuresCpu`) and has no figures for this key, measures what the
   * CPU sustains, and records and saves it if other processes left the machine idle meanwhile
   * (`CpuMeasurement.quiet`). A measurement beside them, or one that runs out of time, is dropped
   * and tried again `wait` later, each wait twice the one before up to `LOADED_RETRY_MAX`: figures
   * taken beside other work never lower what is offered.
   */
  const measureCpu = (
    known: SavedCpu,
    wait: Duration.Duration = measureAgainAfter,
  ): Effect.Effect<void, never, FileSystem.FileSystem | Path.Path | MediaTools.Service> =>
    Effect.gen(function* () {
      if (!measuresCpu || Option.isSome(known.kept)) return;

      const measured = yield* CpuMeasurement.measure(known.cpu, known.version, waitForIdle).pipe(
        Effect.timeoutOption(MEASUREMENT_LIMIT),
      );

      if (Option.isSome(measured) && CpuMeasurement.quiet(measured.value)) {
        const recorded = (yield* Ref.updateAndGet(inventory, (current) =>
          Inventory.withCpu(current, measured.value.figures),
        )).cpu;

        if (Option.isNone(recorded)) return;

        yield* fs.writeFileString(
          cpuFile,
          yield* Schema.encodeEffect(CpuCapacity.StoredFigures)(recorded.value),
        );

        yield* cpuKnown(recorded.value, "measured");

        return;
      }

      yield* Effect.logInfo("TranscodeCapabilities.cpu_measurement_dropped").pipe(
        Effect.annotateLogs({
          busiest: Option.match(measured, {
            onNone: () => "timed out",
            onSome: ({ busiest }) => (busiest === undefined ? "unknown" : busiest.toFixed(2)),
          }),
          retryInMinutes: Duration.toMinutes(wait),
        }),
      );

      yield* Effect.sleep(wait);
      yield* measureCpu(known, Duration.min(Duration.times(wait, 2), LOADED_RETRY_MAX));
    }).pipe(Effect.catchCause(cpuFailed));

  const warmup = Effect.gen(function* () {
    yield* Effect.all([knowBuild, identifyDevices], { concurrency: "unbounded", discard: true });

    const known = yield* savedCpu.pipe(
      Effect.catchCause((cause) => cpuFailed(cause).pipe(Effect.as(Option.none<SavedCpu>()))),
    );

    for (const binding of yield* opened) {
      for (const step of probedSteps(binding.domain, {
        domains,
        verified: new Set(),
        excluded: new Set(),
      })) {
        yield* waitForIdle;
        yield* ensure(
          { key: step.capability, on: step.on, needs: step.needs },
          "warmup",
          undefined,
        );
      }
    }

    if (Option.isSome(known)) yield* measureCpu(known.value).pipe(Effect.forkIn(scope));

    if (domains.length === 0) return;

    yield* Effect.logDebug("TranscodeCapabilities.warm").pipe(
      Effect.annotateLogs({
        verified: [...(yield* Ref.get(inventory)).capabilities.values()].filter(
          (capability) => capability.status === "verified",
        ).length,
      }),
    );
  });

  yield* warmup.pipe(Effect.forkScoped);

  return Service.of({
    current: knownNow,
    resolve,
    diagnose,
    inventory: Ref.get(inventory),
    hardwareEncoder,
  });
});

/** The capability service, from `HARDWARE_ACCELERATION`, `QSV_DEVICE`, and `VAAPI_DEVICE`. */
export const layer: Layer.Layer<
  Service,
  never,
  MediaConfig.Service | MediaTools.Service | FileSystem.FileSystem | Path.Path
> = Layer.effect(Service, make);
