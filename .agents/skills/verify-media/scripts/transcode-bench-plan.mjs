// Plans the benchmark's encodes with the media service's own code, imported from a checkout's
// `apps/media/src` (Node strips the types): the capability service on the build and device under
// test proves what planning may use, as it does before a stream starts, then the encode rung of
// the decision (`encodeIntent`, `replan`) chooses the chain and `hlsCommand` writes its ffmpeg
// arguments, as a session starting at the clip's first frame runs them (`firstRun`). Effect and
// the service's modules come from that checkout's own dependencies, so a checkout of main plans
// as main does. The clips carry no audio, so the plan has none: a session's audio decode and AAC
// encode, which run in the same process, are not in its CPU time.
import { createRequire, registerHooks } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { profileFor } from "./transcode-bench.mjs";

/**
 * Resolves a relative import with no extension to its `.ts` file, as the bundler and Vitest the
 * service is built and tested with do: the contracts package imports its own modules that way.
 */
const resolveTypeScript = (specifier, context, next) => {
  try {
    return next(specifier, context);
  } catch (error) {
    if (error?.code !== "ERR_MODULE_NOT_FOUND" || !/^\.\.?\//.test(specifier) || /\.[cm]?[jt]s$/.test(specifier)) throw error;
    return next(`${specifier}.ts`, context);
  }
};

let hooked = false;

/** The service's modules and the Effect they use, from the checkout at `source`. */
export const loadService = async (source) => {
  if (!hooked) {
    registerHooks({ resolve: resolveTypeScript });
    hooked = true;
  }
  const require = createRequire(join(source, "apps/media/package.json"));
  const dependency = (name) => import(pathToFileURL(require.resolve(name)).href);
  const module = (path) => import(pathToFileURL(join(source, "apps/media/src", path)).href);
  const [effect, node, capabilities, tools, probe, decision, pipeline, command, segments, inventory, ops, config] =
    await Promise.all([
      dependency("effect"),
      dependency("@effect/platform-node"),
      module("playback/transcode-capabilities.ts"),
      module("media/media-tools.ts"),
      module("media/media-probe.ts"),
      module("playback/playback-decision.ts"),
      module("playback/video-pipeline.ts"),
      module("playback/transcode-command.ts"),
      module("playback/hls-plan.ts"),
      module("playback/capability-inventory.ts"),
      module("playback/video-ops.ts"),
      module("testing/test-config.ts"),
    ]);
  return { effect, node, capabilities, tools, probe, decision, pipeline, command, segments, inventory, ops, config };
};

/** The stages of a pipeline, by row: `decode.qsv scale.qsv encode.qsv.hevc`. */
const chainOf = (pipeline) => pipeline.steps.map((step) => step.impl).join(" ");

/**
 * The encode's rate control, as the encode step's capability variant names it (`8/crf`, `8/cbr`),
 * so a table says which mode each row ran.
 */
const modeOf = (pipeline) => {
  const encode = pipeline.steps.at(-1);
  return encode === undefined ? "" : encode.capability.slice(encode.capability.indexOf(":") + 1);
};

/**
 * What `stream-sessions.ts` gives `hlsCommand` for a session's first run (`startGeneration` at
 * segment 0): the probe's start, the first planned start, the whole segment plan, no segment
 * before it, and no audio. Every field `HlsCommand` has is set here, which a test checks against
 * the service's own declaration, so a field the service adds cannot go missing unnoticed.
 */
export const firstRun = ({ service, clip, probe, video, encode, segmentPlan, files, outputDirectory }) => ({
  input: clip,
  sourceStart: probe.startSeconds,
  from: segmentPlan.starts[0] ?? segmentPlan.end,
  videoIndex: video.index,
  videoCodec: video.codec,
  video: encode,
  audio: service.decision.AudioPlan.None(),
  audioCodec: "",
  copiedAudioEnd: undefined,
  segmentStarts: segmentPlan.starts,
  files,
  previousStart: undefined,
  outputDirectory,
});

/** A key and its newest evidence: a probe's outcome, line and time, or a build listing's absence. */
const newestOf = (capability) => {
  const [newest] = capability.evidence;
  return {
    key: capability.key,
    outcome: newest?.outcome ?? (newest?.present === false ? "not in the build" : undefined),
    detail: newest?.detail,
    vulkan: newest?.vulkan,
    millis: newest?.millis,
  };
};

/**
 * How long after its start a planner waits for the keys a plan's chains need to settle, as its
 * warmup probes them, and how often it looks again.
 */
const SETTLE_SECONDS = 1200;

const SETTLE_POLL_MS = 5000;

/**
 * Why a plan's libplacebo tone map cannot be measured, from its candidate keys' capabilities: one
 * rejected by its own probe, which is ffmpeg failing here where the server's does not, as against
 * one refused by the Vulkan device check, which names a GPU the host lacks and leaves the row to
 * plan as the service would. None when no libplacebo key was rejected.
 */
export const placeboRefused = (capabilities) => {
  const placebo = capabilities.find(
    (capability) =>
      capability.key.includes(".placebo:") &&
      capability.status === "unsupported" &&
      capability.evidence[0]?.outcome === "rejected" &&
      capability.evidence[0]?.vulkan === undefined,
  );
  return placebo === undefined
    ? undefined
    : `libplacebo's tone map was rejected by its probe, ffmpeg failing rather than a GPU missing (${placebo.key}: ${placebo.evidence[0]?.detail})`;
};

/**
 * A planner for one build and path: the capability service with `ffmpeg` and `ffprobe` (the
 * build's), `HARDWARE_ACCELERATION=hardware`, its data under `dataDir`, and the GPU at `device`,
 * its probes under the service's own time limit. Each `plan` resolves what the encode needs within
 * `budget` (long, so every probe its cheapest chain needs runs), and again every few seconds while
 * a key of any chain it could plan is unknown: the warmup probes the keys of other chains in the
 * background, and a probe that ran out of time decides nothing until its retry. So it plans what a
 * server that finished its warmup plans, and fails a plan whose keys have not settled
 * `SETTLE_SECONDS` after the planner started. Then it plans and renders. `close` ends the service,
 * its warmup probes with it, so nothing of it runs while the encodes are measured.
 */
export const plannerFor = async (service, { ffmpeg, ffprobe, hardware, dataDir, device, budgetSeconds = 180 }) => {
  const { Duration, Effect, Layer, ManagedRuntime, Option, References, Result } = service.effect;
  const TranscodeCapabilities = service.capabilities;
  const layer = TranscodeCapabilities.layer.pipe(
    Layer.provide(Layer.succeed(TranscodeCapabilities.NegotiationBudget, Duration.seconds(budgetSeconds))),
    Layer.provideMerge(service.tools.layer),
    Layer.provide(
      service.config.testConfigLayer({
        FFMPEG_PATH: ffmpeg,
        FFPROBE_PATH: ffprobe,
        DATA_DIR: dataDir,
        TRANSCODE_DIR: join(dataDir, "transcode"),
        HARDWARE_ACCELERATION: hardware,
        QSV_DEVICE: device,
        VAAPI_DEVICE: device,
      }),
    ),
    Layer.provideMerge(service.node.NodeServices.layer),
    // The service logs what it finds as it would on a server; the benchmark records it itself.
    Layer.provideMerge(Layer.succeed(References.MinimumLogLevel, "Error")),
  );
  const runtime = ManagedRuntime.make(layer);
  const settleBy = Date.now() + SETTLE_SECONDS * 1000;

  const plan = ({ clip, codec, maxHeight, sizeBytes, modifiedAtMs, outputDirectory }) =>
    runtime.runPromise(
      Effect.gen(function* () {
        const capabilities = yield* TranscodeCapabilities.Service;
        const probe = yield* service.probe.probeFile(clip);
        const video = probe.video;
        if (video === undefined) return { refused: "no-video-stream" };
        const client = profileFor(codec);
        const intent = service.decision.encodeIntent(probe, video, client, { quality: { maxHeight } });
        if (intent === undefined) return { refused: "no-transcode-target" };
        const scope = service.inventory.sourceScope(`bench-${codec}`, sizeBytes, modifiedAtMs, video.index);
        const source = service.pipeline.sourceOf(video);
        let snapshot;
        // Each set of keys the plan found unknown, in turn, which it records.
        const waited = [];
        for (;;) {
          snapshot = yield* capabilities.resolve({ scope, path: clip, stream: video.index, source, intent, excluded: new Set() });
          const inventory = yield* capabilities.inventory;
          const unknown = [...service.pipeline.candidateKeys(source, intent, snapshot).keys()]
            .map((key) => ({ key, capability: service.inventory.capabilityOf(inventory, key, scope) }))
            .filter(({ capability }) => capability.status === "unknown");
          if (unknown.length === 0) break;
          const keys = unknown.map(({ key }) => key);
          if (waited.at(-1)?.join() !== keys.join()) waited.push(keys);
          if (Date.now() > settleBy) return { failed: `probes did not settle: ${keys.join(", ")}` };
          yield* Effect.sleep(Duration.millis(SETTLE_POLL_MS));
        }
        // libplacebo's tone map refused by its own probe (not by the Vulkan device check, which names
        // a GPU the host lacks) is ffmpeg failing here where the server's does not: the row fails,
        // not measures the chain the service falls back to.
        const settled = yield* capabilities.inventory;
        const refused = placeboRefused(
          [...service.pipeline.candidateKeys(source, intent, snapshot).keys()].map((key) => service.inventory.capabilityOf(settled, key, scope)),
        );
        if (refused !== undefined) return { failed: refused };
        const encoded = service.decision.replan(video, intent, snapshot);
        if (Result.isFailure(encoded)) return { refused: encoded.failure };
        const encode = encoded.success;
        const inventory = yield* capabilities.inventory;
        const build = Option.getOrUndefined(inventory.build);
        const segmentPlan = service.segments.planGridSegments(probe.startSeconds, probe.durationSeconds, {
          quickStart: probe.startSeconds,
        });
        const run = service.command.hlsCommand(
          firstRun({
            service,
            clip,
            probe,
            video,
            encode,
            segmentPlan,
            files: service.ops.shaderCacheFiles(build, dataDir),
            outputDirectory,
          }),
        );
        return {
          args: run.args,
          chain: chainOf(encode.pipeline),
          mode: modeOf(encode.pipeline),
          width: encode.output.width,
          height: encode.output.height,
          bitrate: encode.output.bitrate,
          starts: segmentPlan.starts,
          end: segmentPlan.end,
          frameRate: video.frameRate,
          duration: probe.durationSeconds,
          waited,
        };
      }),
    );

  const describe = () =>
    runtime.runPromise(
      Effect.gen(function* () {
        const inventory = yield* (yield* TranscodeCapabilities.Service).inventory;
        const build = Option.getOrUndefined(inventory.build);
        return {
          version: build?.version,
          devices: [...inventory.devices.values()].map((device) => ({
            domain: device.domain,
            node: device.node,
            opened: device.opened,
            pci: device.pci,
            kernelDriver: device.kernelDriver,
            userDriver: device.userDriver,
          })),
          // The keys the service refused and its newest reason for each (a probe's outcome and
          // line, or a Vulkan device check's refusal), which say why a chain it prefers was not
          // planned.
          refused: [...inventory.capabilities.values()]
            .filter((capability) => capability.status === "unsupported")
            .map(newestOf)
            .toSorted((a, b) => a.key.localeCompare(b.key)),
          // The keys still unknown after their probes, with the newest evidence of each.
          unsettled: [...inventory.capabilities.values()]
            .filter((capability) => capability.status === "unknown" && capability.evidence.length > 0)
            .map((capability) => ({ ...newestOf(capability), inconclusive: capability.inconclusive }))
            .toSorted((a, b) => a.key.localeCompare(b.key)),
        };

      }),
    );

  return { plan, describe, close: () => runtime.dispose() };
};

