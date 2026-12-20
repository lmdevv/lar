import { isReceiverCredential } from "@lar-media/contracts/cast";
import { PlayerObservation } from "@lar-media/contracts/diagnostics";
import type { NegotiateResponse } from "@lar-media/contracts/media-playback";
import type { PlayerDiagnostics } from "@lar-media/sdk/effect";
import type { ErrorData, FragLoadedData, LoadStats } from "hls.js";

/** Why a stream stopped playing. */
export type StreamFailure =
  /** A media request was answered with this status. */
  | { readonly kind: "http"; readonly status: number }
  /** The browser could not demux or decode what arrived. */
  | { readonly kind: "media" }
  /** A media request got no answer. */
  | { readonly kind: "network" };

/** Receives what the player saw, for the player diagnostics. */
export type Observe = (observation: PlayerObservation) => void;

interface StreamReport {
  readonly observe: Observe;
  readonly reached: (stage: PlayerDiagnostics.StartupStage) => void;
}

const fragmentLoaded = ({ frag }: FragLoadedData): PlayerObservation | null => {
  if (frag.sn === "initSegment") return null;
  const { loading, loaded } = frag.stats;

  return PlayerObservation.cases.FragmentLoaded.make({
    segment: Math.max(0, frag.sn),
    durationMs: Math.max(0, Math.round(loading.end - loading.start)),
    firstByteMs: Math.max(0, Math.round(loading.first - loading.start)),
    bytes: Math.max(0, Math.round(loaded)),
  });
};

/** A stream failure in a sentence. */
export const describeFailure = (failure: StreamFailure): string => {
  if (failure.kind === "http")
    return `A media request was answered with HTTP ${String(failure.status)}`;

  return failure.kind === "media"
    ? "The browser could not demux or decode the stream"
    : "A media request got no answer";
};

/** What the element's own failure looks like to the service. */
export const failureObservation = (failure: StreamFailure): PlayerObservation =>
  PlayerObservation.cases.PlayerError.make({
    source: "html-video",
    kind: failure.kind,
    detail: describeFailure(failure),
    fatal: true,
    status: failure.kind === "http" ? failure.status : undefined,
  });

const hlsError = (data: ErrorData): PlayerObservation =>
  PlayerObservation.cases.PlayerError.make({
    source: "hls.js",
    kind: data.details.slice(0, 64) || "unknown",
    detail: (data.error.message || data.type).slice(0, 300),
    fatal: data.fatal,
    status: data.response?.code,
  });

/** A stream playing in an element. */
export interface AttachedStream {
  /** How the element plays it. */
  readonly engine: "element" | "hls.js";
  /**
   * Loads another playlist of the same HLS stream (a new generation) at `seconds`, and resolves
   * once the element can play there. The element is left paused: a new source empties it.
   */
  readonly reloadPlaylist: (url: string, seconds: number) => Promise<void>;
  /**
   * Whether a segment request waits for the media service to start answering, as while its
   * encoder runs late; always false for the element, which sees none of its requests.
   */
  readonly waitingOnService: () => boolean;
  /**
   * Cumulative media bytes loaded for the current attachment; null when the engine does not report
   * transfer progress (native `<video>`).
   */
  readonly loadedBytes: () => number | null;
  /**
   * Observed fragment download throughput in bits per second across recent non-init fragments;
   * null when no sufficient samples exist or the engine does not report them.
   */
  readonly observedBitrateBps: () => number | null;
  /** Stops loading and frees the element for the next stream. */
  readonly detach: () => void;
}

const TERMINAL_STATUSES: ReadonlySet<number> = new Set([401, 403, 404, 410]);

/** Minimum non-init fragment size in bytes to include in throughput sampling. */
const MIN_THROUGHPUT_BYTES = 100_000;

/** Rolling window of recent fragment throughput samples kept for median estimation. */
const MAX_THROUGHPUT_SAMPLES = 8;

const medianBps = (samples: ReadonlyArray<number>): number | null => {
  if (samples.length === 0) return null;

  const sorted = samples.toSorted((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  const upper = sorted[middle];

  if (upper === undefined) return null;

  if (sorted.length % 2 === 1) return upper;

  const lower = sorted[middle - 1];

  return lower === undefined ? upper : (lower + upper) / 2;
};

const nonNegativeBytes = (value: number): number =>
  Number.isFinite(value) && value > 0 ? Math.round(value) : 0;

/** `MediaError.MEDIA_ERR_NETWORK`. */
const MEDIA_ERR_NETWORK = 2;

/**
 * Whether this browser plays HLS through hls.js: Media Source Extensions are present and the
 * browser is not Safari, whose native player handles HLS (and AirPlay) better.
 */
export const usesHlsJs = (mse: boolean): boolean =>
  mse && !/^((?!chrome|android).)*safari/iu.test(navigator.userAgent);

const canPlay = (element: HTMLVideoElement): Promise<void> =>
  new Promise((resolve) => {
    element.addEventListener(
      "canplay",
      () => {
        resolve();
      },
      { once: true },
    );
  });

/** Sets `seconds` once the element knows the media's duration, as `src` loads start at zero. */
const startAt = (element: HTMLVideoElement, seconds: number): void => {
  if (seconds <= 0) return;

  element.addEventListener(
    "loadedmetadata",
    () => {
      element.currentTime = seconds;
    },
    { once: true },
  );
};

const attachToElement = (
  element: HTMLVideoElement,
  url: string,
  seconds: number,
  onFailure: (failure: StreamFailure) => void,
  { observe }: StreamReport,
): AttachedStream => {
  const onError = (): void => {
    const failure: StreamFailure =
      element.error?.code === MEDIA_ERR_NETWORK ? { kind: "network" } : { kind: "media" };

    observe(failureObservation(failure));
    onFailure(failure);
  };

  element.addEventListener("error", onError);
  startAt(element, seconds);
  element.src = url;

  return {
    engine: "element",
    reloadPlaylist: (next, from) => {
      startAt(element, from);
      element.src = next;

      return canPlay(element);
    },
    waitingOnService: () => false,
    loadedBytes: () => null,
    observedBitrateBps: () => null,
    detach: () => {
      element.removeEventListener("error", onError);
      element.removeAttribute("src");
      element.load();
    },
  };
};

const failureOf = (data: ErrorData, mediaError: boolean): StreamFailure | null => {
  const status = data.response?.code;

  if (status !== undefined && TERMINAL_STATUSES.has(status)) return { kind: "http", status };

  if (!data.fatal) return null;

  if (mediaError) return { kind: "media" };

  return status === undefined || status === 0 ? { kind: "network" } : { kind: "http", status };
};

/**
 * Loads hls.js ahead of the stream that needs it. The player calls this as playback starts, so
 * the script downloads alongside the start and the negotiation instead of after them; the module
 * loads once.
 */
// The light build leaves out subtitles, DRM, and alternate audio renditions, which these streams
// never use: subtitles load as WebVTT `<track>` elements and audio is muxed.
const preloadHlsJs = () => import("hls.js/light");

const attachHlsJs = async (
  element: HTMLVideoElement,
  url: string,
  seconds: number,
  onFailure: (failure: StreamFailure) => void,
  { observe, reached }: StreamReport,
): Promise<AttachedStream> => {
  const { default: Hls } = await preloadHlsJs();
  let mediaRecoveries = 0;
  let startFrom = seconds;

  const hls = new Hls({
    // Loading starts by hand once each playlist is parsed: a new generation's playlist starts
    // later in the film, and hls.js would otherwise start it from the first configured position.
    autoStartLoad: false,
    startFragPrefetch: true,
    testBandwidth: false,
    maxBufferLength: 30,
    backBufferLength: 30,
    fragLoadPolicy: {
      default: {
        maxTimeToFirstByteMs: 20_000,
        maxLoadTimeMs: 60_000,
        timeoutRetry: { maxNumRetry: 2, retryDelayMs: 0, maxRetryDelayMs: 0 },
        errorRetry: { maxNumRetry: 6, retryDelayMs: 500, maxRetryDelayMs: 4_000 },
      },
    },
  });

  // The segment loading now: hls.js stamps `loading.first` when the answer's headers arrive
  // and increments `loading.loaded` as chunks arrive.
  let loading: LoadStats | null = null;
  let completedBytes = 0;
  const throughputSamples: Array<number> = [];

  hls.on(Hls.Events.FRAG_LOADING, (_event, { frag }) => {
    loading = frag.stats;
  });

  hls.on(Hls.Events.FRAG_LOADED, (_event, data) => {
    const bytes = nonNegativeBytes(data.frag.stats.loaded);

    completedBytes += bytes;
    loading = null;

    if (data.frag.sn !== "initSegment" && bytes >= MIN_THROUGHPUT_BYTES) {
      const durationMs = data.frag.stats.loading.end - data.frag.stats.loading.start;

      if (Number.isFinite(durationMs) && durationMs > 0) {
        throughputSamples.push((bytes * 8 * 1000) / durationMs);

        if (throughputSamples.length > MAX_THROUGHPUT_SAMPLES) throughputSamples.shift();
      }
    }

    const loaded = fragmentLoaded(data);

    if (loaded === null) return;
    observe(loaded);
    reached("firstFragmentLoaded");
  });

  hls.on(Hls.Events.MANIFEST_LOADED, () => {
    reached("manifestLoaded");
  });

  hls.on(Hls.Events.ERROR, (_event, data) => {
    if (data.frag !== undefined) loading = null;
    observe(hlsError(data));
    const failure = failureOf(data, data.type === Hls.ErrorTypes.MEDIA_ERROR);

    if (failure === null) return;

    // Recovering the media element cannot buffer a codec the browser refuses, and hls.js reports
    // nothing fatal after it, so a codec it cannot buffer fails the stream at once.
    const unbufferable =
      data.details === Hls.ErrorDetails.BUFFER_ADD_CODEC_ERROR ||
      data.details === Hls.ErrorDetails.BUFFER_INCOMPATIBLE_CODECS_ERROR;

    if (failure.kind === "media" && mediaRecoveries === 0 && !unbufferable) {
      mediaRecoveries += 1;
      observe(
        PlayerObservation.cases.Recovery.make({
          action: "media-error-recovery",
          reason: data.details.slice(0, 120),
        }),
      );
      hls.recoverMediaError();

      return;
    }

    hls.stopLoad();
    onFailure(failure);
  });

  hls.on(Hls.Events.MANIFEST_PARSED, () => {
    hls.startLoad(startFrom);
  });

  hls.attachMedia(element);
  hls.loadSource(url);

  return {
    engine: "hls.js",
    reloadPlaylist: (next, from) => {
      hls.stopLoad();
      loading = null;
      completedBytes = 0;
      throughputSamples.length = 0;
      startFrom = from;
      // A new URL re-creates the MediaSource, which empties the element; loading starts at
      // `from` once the playlist is parsed.
      hls.loadSource(next);

      return canPlay(element);
    },
    waitingOnService: () => loading !== null && loading.loading.first === 0 && !loading.aborted,
    loadedBytes: () =>
      completedBytes +
      (loading !== null && !loading.aborted ? nonNegativeBytes(loading.loaded) : 0),
    observedBitrateBps: () => medianBps(throughputSamples),
    detach: () => {
      hls.destroy();
      element.removeAttribute("src");
      element.load();
    },
  };
};

/**
 * Plays `stream` in `element` from `seconds`. `onFailure` hears about failures the stream cannot
 * recover from by itself; hls.js retries busy answers (503) on its own first. `report` hears
 * the element's failures, and hls.js segment loads, errors, recoveries, and startup stages; the
 * element reports no stages.
 */
const attachStream = (
  element: HTMLVideoElement,
  stream: Pick<NegotiateResponse, "mode" | "url">,
  seconds: number,
  hlsJs: boolean,
  onFailure: (failure: StreamFailure) => void,
  report: StreamReport,
): Promise<AttachedStream> =>
  stream.mode !== "direct" && hlsJs
    ? attachHlsJs(element, stream.url, seconds, onFailure, report)
    : Promise.resolve(attachToElement(element, stream.url, seconds, onFailure, report));

/**
 * How a player plays negotiated streams in its element: `attachStream` bound to the element and
 * its engine.
 */
export interface StreamAttacher {
  /** Loads the HLS player ahead of the first stream, when streams play through hls.js. */
  readonly preload: () => void;
  /** Plays `stream` from `seconds`, as `attachStream` does. */
  readonly attach: (
    stream: Pick<NegotiateResponse, "mode" | "url">,
    seconds: number,
    onFailure: (failure: StreamFailure) => void,
    report: StreamReport,
  ) => Promise<AttachedStream>;
}

/** A guest can only forward the source when the TV has its own credential. */
export const allowsRemotePlayback = (
  stream: Pick<NegotiateResponse, "url"> | null,
  guest: boolean,
): boolean =>
  !guest ||
  (stream !== null &&
    URL.canParse(stream.url) &&
    isReceiverCredential(new URL(stream.url).searchParams.get("ticket") ?? ""));

/** Plays streams in `element`, HLS through hls.js when `hlsJs` is set (`usesHlsJs`). */
export const elementAttacher = (
  element: HTMLVideoElement,
  hlsJs: boolean,
  guest: boolean,
): StreamAttacher => ({
  preload: () => {
    if (hlsJs) void preloadHlsJs().catch(() => undefined);
  },
  attach: (stream, seconds, onFailure, report) => {
    // Apply the source's policy before Safari starts loading it, even on a stream switch.
    const allowed = allowsRemotePlayback(stream, guest);
    element.setAttribute("x-webkit-airplay", allowed ? "allow" : "deny");
    element.toggleAttribute("disableremoteplayback", !allowed);

    return attachStream(element, stream, seconds, hlsJs, onFailure, report);
  },
});
