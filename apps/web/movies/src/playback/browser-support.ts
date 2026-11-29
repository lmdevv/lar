import type { MediaSupport } from "./capabilities";

/** Questions whose answers playback waits for, and the wait (`answerWait`). */
export interface AnswerWait {
  /** Asks `question`: answers it, and keeps it among the unanswered until it settles. */
  readonly asked: <A>(question: Promise<A>) => Promise<A>;
  /**
   * Settles once every question asked so far is answered, or after the wait's limit; never
   * rejects. A question still unanswered after a full wait is not waited for again.
   */
  readonly answered: () => Promise<void>;
}

/**
 * A wait of at most `limitMs` for the questions asked through it, so a question that never settles
 * holds back only the first playback after it was asked.
 */
export const answerWait = (limitMs: number): AnswerWait => {
  const unanswered = new Set<Promise<unknown>>();
  const waitedOut = new WeakSet<Promise<unknown>>();

  const asked = <A>(question: Promise<A>): Promise<A> => {
    unanswered.add(question);

    const settled = (): void => {
      unanswered.delete(question);
    };

    question.then(settled, settled);

    return question;
  };

  const answered = async (): Promise<void> => {
    const pending = [...unanswered].filter((question) => !waitedOut.has(question));

    if (pending.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const late = await Promise.race([
      Promise.allSettled(pending).then(() => false),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(true), limitMs);
      }),
    ]);

    clearTimeout(timer);

    if (late) for (const question of pending) waitedOut.add(question);
  };

  return { asked, answered };
};

/**
 * The wait for the answers that decide the screen's HDR (`askHdr`), at most a second: playback
 * starts without them after that. Only an HDR display asks them, so an SDR screen never waits.
 */
const hdrAnswers = answerWait(1000);

/**
 * The Media Capabilities API's answers, by content type: whether 1080p of it decodes
 * power-efficiently. A type is asked about the first time capability detection reads it, so the
 * title page's detection fills this before the player's; until a type's answer arrives, it reads
 * as unknown, and the media service then never encodes AV1 for this browser's sake. Playback does
 * not wait for these.
 */
const efficient = new Map<string, boolean | undefined>();

const askEfficiency = (type: string, kind: MediaDecodingType): void => {
  efficient.set(type, undefined);
  navigator.mediaCapabilities
    .decodingInfo({
      type: kind,
      video: { contentType: type, width: 1920, height: 1080, bitrate: 8_000_000, framerate: 24 },
    })
    .then(
      (info) => efficient.set(type, info.supported && info.powerEfficient),
      () => efficient.delete(type),
    );
};

/**
 * The Media Capabilities API's answers to whether this browser plays 4K HEVC Main 10 in BT.2020 by
 * transfer, asked the first time detection reads one, as `efficient` is.
 */
const hdr = new Map<"pq" | "hlg", boolean | undefined>();

const askHdr = (transfer: "pq" | "hlg", kind: MediaDecodingType): void => {
  hdr.set(transfer, undefined);
  hdrAnswers
    .asked(
      navigator.mediaCapabilities.decodingInfo({
        type: kind,
        video: {
          contentType: 'video/mp4; codecs="hvc1.2.4.L153.B0"',
          width: 3840,
          height: 2160,
          bitrate: 20_000_000,
          framerate: 24,
          colorGamut: "rec2020",
          transferFunction: transfer,
          ...hdrMetadataOf(transfer),
        },
      }),
    )
    .then(
      (info) => hdr.set(transfer, info.supported),
      () => hdr.delete(transfer),
    );
};

/** HDR10's static metadata, which a PQ stream carries; HLG carries none. */
const hdrMetadataOf = (transfer: "pq" | "hlg"): Pick<VideoConfiguration, "hdrMetadataType"> =>
  transfer === "pq" ? { hdrMetadataType: "smpteSt2086" } : {};

/** This browser's media checks. */
export const browserMediaSupport = (): MediaSupport => {
  const probe = document.createElement("video");

  const source =
    window.ManagedMediaSource ?? ("MediaSource" in window ? window.MediaSource : undefined);

  const kind: MediaDecodingType = source === undefined ? "file" : "media-source";

  return {
    canPlayType: (type) => probe.canPlayType(type),
    isTypeSupported: source === undefined ? null : (type: string) => source.isTypeSupported(type),
    hdrDisplay: window.matchMedia("(dynamic-range: high)").matches,
    powerEfficient: (type) => {
      if (!efficient.has(type) && "mediaCapabilities" in navigator) askEfficiency(type, kind);

      return efficient.get(type);
    },
    hdrDecodes: (transfer) => {
      if (!hdr.has(transfer) && "mediaCapabilities" in navigator) askHdr(transfer, kind);

      return hdr.get(transfer);
    },
    answered: hdrAnswers.answered,
  };
};

/** Whether setting `volume` on a media element takes effect; iPhones ignore it. */
export const volumeIsSettable = (): boolean => {
  const probe = document.createElement("video");

  probe.volume = 0.5;

  return probe.volume === 0.5;
};
