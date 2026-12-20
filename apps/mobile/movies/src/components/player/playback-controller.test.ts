import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";

import {
  MEDIA_ROUTES,
  NegotiateResponse,
  SeekResponse,
  TranscodeCapacityReached,
} from "@lar-media/contracts/media-playback";
import { Brand, Result, Schema } from "effect";
import type { VideoPlayerEvents, VideoPlayerStatus, VideoSource } from "expo-video";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { CoreStart } from "@/lib/player/play-session";
import { startedPlay } from "@/lib/player/play-session";
import { PlaybackStop } from "@/lib/player/policy";
import type { QualityChoice } from "@/lib/player/quality";

import { PlaySource, PlayerController, PlayerPhase } from "./playback-controller";
import type { StreamVideo } from "./playback-controller";

type VideoEvents = Pick<
  VideoPlayerEvents,
  "playingChange" | "statusChange" | "playToEnd" | "timeUpdate" | "sourceLoad"
>;

type Listeners = { [Name in keyof VideoEvents]: Set<VideoEvents[Name]> };

/** The source the controller hands a native player: its URL among other settings. */
const decodeSource = Schema.decodeUnknownSync(Schema.Struct({ uri: Schema.String }));

/** Where a listening server is. */
const decodeAddress = Schema.decodeUnknownSync(Schema.Struct({ port: Schema.Int }));

/**
 * AVPlayer as the controller drives it: it loads, plays once ready if asked to, and fails when
 * told to.
 */
class TestVideo implements StreamVideo {
  currentTime = 0;
  playbackRate = 1;
  playing = false;
  status: VideoPlayerStatus = "loading";
  bufferedPosition = 0;
  timeUpdateEventInterval = 0;
  volume = 1;
  staysActiveInBackground = false;
  showNowPlayingNotification = false;
  allowsExternalPlayback = false;
  released = false;
  /** Asked to play while loading, so it plays once ready. */
  #waitingToPlay = false;
  readonly #listeners: Listeners = {
    playingChange: new Set(),
    statusChange: new Set(),
    playToEnd: new Set(),
    timeUpdate: new Set(),
    sourceLoad: new Set(),
  };

  /** The URL the player opened. */
  readonly uri: string;

  constructor(source: VideoSource) {
    this.uri = decodeSource(source).uri;
  }

  play(): void {
    if (this.status === "readyToPlay") this.#setPlaying(true);
    else this.#waitingToPlay = true;
  }

  pause(): void {
    this.#waitingToPlay = false;
    this.#setPlaying(false);
  }

  #setPlaying(playing: boolean): void {
    if (this.playing === playing) return;
    this.playing = playing;

    for (const listener of this.#listeners.playingChange) listener({ isPlaying: playing });
  }

  release(): void {
    this.released = true;
  }

  addListener<Name extends keyof VideoEvents>(event: Name, listener: VideoEvents[Name]) {
    const set: Set<VideoEvents[Name]> = this.#listeners[event];

    set.add(listener);

    return {
      remove: () => {
        set.delete(listener);
      },
    };
  }

  /** AVPlayer's status changes, with its error when it failed. */
  fireStatus(status: VideoPlayerStatus, message?: string): void {
    this.status = status;

    for (const listener of this.#listeners.statusChange) {
      listener(message === undefined ? { status } : { status, error: { message } });
    }

    if (status === "readyToPlay" && this.#waitingToPlay) this.#setPlaying(true);

    if (status === "error") this.#setPlaying(false);
  }
}

const titleId = Brand.nominal<CoreStart["titleId"]>()("title1");

const fileId = Brand.nominal<CoreStart["file"]["id"]>()("file1");

const coreStart: CoreStart = {
  titleId,
  episodeId: null,
  episode: null,
  file: {
    id: fileId,
    titleId,
    episodeId: null,
    versionName: null,
    sizeBytes: 1_000,
    probe: {
      container: "mkv",
      durationMs: 1_500_000,
      bitRate: null,
      video: [],
      audio: [],
      subtitles: [],
      chapters: [],
    },
    externalSubtitles: [],
    hdr: false,
    trickplay: null,
  },
  resumePositionMs: 0,
  playbackId: "4d1c2a52-0b5e-4f7e-9d6c-8b2f1e3a7c90",
  startedAt: 1_762_000_000_000,
  ticket: "t1.ticket-one",
  expiresAt: 4_102_444_800_000,
};

const encodeStream = Schema.encodeSync(Schema.toCodecJson(NegotiateResponse));

const encodeSeek = Schema.encodeSync(Schema.toCodecJson(SeekResponse));

const decodeStream = Schema.decodeUnknownSync(NegotiateResponse);

const NegotiateBody = Schema.Struct({
  capabilities: Schema.Struct({
    videoCodecs: Schema.Array(
      Schema.Struct({
        codec: Schema.String,
        dynamicRanges: Schema.optional(Schema.Array(Schema.String)),
      }),
    ),
    hdrScreen: Schema.optional(Schema.Array(Schema.String)),
  }),
  startSeconds: Schema.Finite,
  audioStreamIndex: Schema.optional(Schema.Int),
  quality: Schema.optional(
    Schema.Struct({
      maxHeight: Schema.optional(Schema.Int),
      maxBitrate: Schema.optional(Schema.Int),
    }),
  ),
  connection: Schema.optional(Schema.Struct({ stalled: Schema.Boolean })),
});

const decodeNegotiation = Schema.decodeUnknownSync(Schema.fromJsonString(NegotiateBody));

const StreamBody = Schema.Struct({ streamId: Schema.String });

const decodeStreamBody = Schema.decodeUnknownSync(Schema.fromJsonString(StreamBody));

/** The stream id named `name`, in the 22 characters the service's ids take. */
const idOf = (name: string): string => name.padEnd(22, "0");

/** The playlist of the stream named `name`. */
const playlistOf = (base: string, name: string): string =>
  `${base}/media/hls/${idOf(name)}/1/index.m3u8`;

/** An HLS transcode of the file named `name`, in `codec`, from `startSeconds`. */
const transcode = (base: string, name: string, codec: string, startSeconds = 0) =>
  decodeStream({
    mode: "transcode-qsv",
    url: playlistOf(base, name),
    streamId: idOf(name),
    generation: 1,
    startSeconds,
    durationSeconds: 1500,
    video: { codec, width: 1920, height: 1080, dynamicRange: "sdr" },
    transcode: {
      stages: [{ op: "encode", domain: "qsv", impl: `encode.qsv.${codec}` }],
      changes: [],
    },
    subtitles: [],
    expiresAt: 4_102_444_800_000,
  });

/** A copy of the file named `name`, a 4K HEVC HDR10 remux no encoder makes, from `startSeconds`. */
const copy = (base: string, name: string, startSeconds = 0) =>
  decodeStream({
    mode: "remux",
    url: playlistOf(base, name),
    streamId: idOf(name),
    generation: 1,
    startSeconds,
    durationSeconds: 1500,
    video: { codec: "hevc", width: 3840, height: 2160, dynamicRange: "hdr10" },
    transcode: { stages: [], changes: [] },
    subtitles: [],
    expiresAt: 4_102_444_800_000,
  });

/**
 * One answer of the media service to a negotiation, and how long it takes: a stream, or a refusal
 * for want of a free transcode slot.
 */
type Answer = (
  | { readonly stream: NegotiateResponse }
  | { readonly refused: TranscodeCapacityReached }
) & { readonly delayMs?: number };

const encodeRefusal = Schema.encodeSync(Schema.toCodecJson(TranscodeCapacityReached));

const bodyOf = (request: IncomingMessage): Promise<string> =>
  new Promise((resolve, reject) => {
    const chunks: Array<Buffer> = [];

    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });

const servers: Array<Server> = [];

/** Answers `response` with `status` and the JSON text `json`. */
const reply = (response: ServerResponse, status: number, json: string): void => {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(json);
};

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    ),
  );
});

/**
 * A media service over HTTP that answers the n-th negotiation with `answers(base)[n]`, moves a
 * stream to its current playlist on a seek, and records the negotiations and stops it was sent.
 */
const mediaService = async (answers: (base: string) => ReadonlyArray<Answer>) => {
  const negotiations: Array<typeof NegotiateBody.Type> = [];
  const stops: Array<string> = [];
  const streams = new Map<string, NegotiateResponse>();
  let script: ReadonlyArray<Answer> = [];

  const server = createServer((request, response) => {
    void bodyOf(request).then(async (body) => {
      if (request.url === MEDIA_ROUTES.negotiate) {
        const answer = script[negotiations.length];

        negotiations.push(decodeNegotiation(body));

        if (answer === undefined) return reply(response, 500, '{"message":"no more streams"}');

        if ("stream" in answer) streams.set(answer.stream.streamId ?? "", answer.stream);

        if (answer.delayMs !== undefined) {
          await new Promise((resolve) => setTimeout(resolve, answer.delayMs));
        }

        if ("refused" in answer) {
          return reply(response, 503, JSON.stringify(encodeRefusal(answer.refused)));
        }

        return reply(response, 200, JSON.stringify(encodeStream(answer.stream)));
      }

      if (request.url === MEDIA_ROUTES.seek) {
        const stream = streams.get(decodeStreamBody(body).streamId);

        if (stream?.streamId === undefined) {
          return reply(response, 404, '{"message":"no such stream"}');
        }

        const moved = encodeSeek({
          streamId: stream.streamId,
          generation: stream.generation ?? 1,
          playlistUrl: stream.url,
          mode: stream.mode,
          video: stream.video,
          transcode: stream.transcode ?? { stages: [], changes: [] },
        });

        return reply(response, 200, JSON.stringify(moved));
      }

      if (request.url === MEDIA_ROUTES.stop) stops.push(decodeStreamBody(body).streamId);

      return reply(response, 200, "{}");
    });
  });

  servers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const base = `http://127.0.0.1:${String(decodeAddress(server.address()).port)}`;

  script = answers(base);

  return { base, negotiations, stops, streams };
};

/** Waits until `check` holds, for at most two seconds. */
const eventually = (check: () => boolean): Promise<void> =>
  vi.waitFor(
    () => {
      expect(check()).toBe(true);
    },
    { timeout: 2000, interval: 10 },
  );

/**
 * A controller of the start against `base` on an SDR screen, or an HDR one, at `quality`, with
 * every player it made.
 */
const playing = (base: string, hdrScreen = false, quality: QualityChoice = "auto") => {
  const videos: Array<TestVideo> = [];

  const controller = new PlayerController({
    createVideo: (source) => {
      const video = new TestVideo(source);

      videos.push(video);

      return video;
    },
    services: {
      report: () => Promise.resolve({ applied: true, watched: false }),
      sendDiagnostics: () => Promise.resolve(),
    },
    onNewSession: () => undefined,
    session: () => false,
    quality,
    intentAt: null,
    play: true,
    background: false,
    hdrScreen,
  });

  const play = Result.getOrThrow(startedPlay(coreStart, base));

  controller.start(PlaySource.Streamed({ play, atMs: 0, audioStreamIndex: null }));

  return { controller, videos };
};

/** The codecs a negotiation said the device plays. */
const codecsOf = (negotiation: typeof NegotiateBody.Type | undefined): ReadonlyArray<string> =>
  negotiation?.capabilities.videoCodecs.map((support) => support.codec) ?? [];

/**
 * AVPlayer cannot decode the HEVC stream: it fails, fails again once the stream reloads, and the
 * controller drops HEVC and negotiates again.
 */
const failTwice = async (videos: ReadonlyArray<TestVideo>, from: number): Promise<void> => {
  await eventually(() => videos.length > from);
  videos[from]?.fireStatus("error", "Cannot Decode");
  await eventually(() => videos.length > from + 1);
  videos[from + 1]?.fireStatus("error", "Cannot Decode");
};

describe("PlayerController's downloaded subtitles", () => {
  const track = {
    id: "d" + "a".repeat(32),
    providerId: 1042,
    title: "Shoreline.srt",
    language: "en",
    hearingImpaired: false,
  };

  const other = { ...track, providerId: 1043, id: "d" + "b".repeat(32) };

  it("keeps subtitle changes through a new HLS generation and a playlist reload", async () => {
    const service = await mediaService((base) => [{ stream: copy(base, "movie") }]);
    const { controller, videos } = playing(service.base);
    const tracks = () => controller.getSnapshot().playback?.stream.subtitles.map((item) => item.id);

    try {
      await eventually(() => videos.length === 1);
      controller.updateSubtitle({ fileId, track });
      const url = `${service.base}/media/hls/${idOf("movie")}/2/index.m3u8`;

      service.streams.set(idOf("movie"), { ...copy(service.base, "movie"), generation: 2, url });
      controller.seek(600_000);
      controller.updateSubtitle({ fileId, track: other });
      await eventually(() => videos.length === 2);
      expect(videos[1]?.uri).toBe(url);
      expect(tracks()).toEqual([track.id, other.id]);
      expect(controller.getSnapshot().subtitleId).toBe(other.id);

      videos[1]?.fireStatus("error", "Cannot Decode");
      controller.updateSubtitle({ fileId, remove: other.id });
      await eventually(() => videos.length === 3);
      expect(tracks()).toEqual([track.id]);
      expect(controller.getSnapshot().subtitleId).toBeNull();
      expect(service.negotiations).toHaveLength(1);
    } finally {
      controller.dispose();
    }
  });

  it("selects only this edition's download and leaves the video and other selections alone", async () => {
    const service = await mediaService((base) => [{ stream: copy(base, "movie") }]);
    const { controller, videos } = playing(service.base);
    const tracks = () => controller.getSnapshot().playback?.stream.subtitles;
    const selected = () => controller.getSnapshot().subtitleId;

    try {
      await eventually(() => videos.length === 1);
      controller.updateSubtitle({ fileId, track });
      expect(selected()).toBe(track.id);
      expect(tracks()?.[0]?.url).toBe(
        `${service.base}/media/subtitles/${fileId}/${track.id}.vtt?ticket=${coreStart.ticket}`,
      );
      controller.updateSubtitle({ fileId: "another-edition", track: other });
      expect(selected()).toBe(track.id);
      expect(tracks()).toHaveLength(1);
      controller.updateSubtitle({ fileId, track: other });
      controller.updateSubtitle({ fileId, remove: track.id });
      expect(selected()).toBe(other.id);
      expect(tracks()?.map((item) => item.id)).toEqual([other.id]);
      controller.updateSubtitle({ fileId, remove: other.id });
      expect(selected()).toBeNull();
      expect(tracks()).toEqual([]);
      expect(videos).toHaveLength(1);
      expect(service.negotiations).toHaveLength(1);
    } finally {
      controller.dispose();
    }
  });
});

describe("PlayerController's screen", () => {
  it("declares HDR10 and HLG on a screen AVFoundation says shows HDR, and none on an SDR one", async () => {
    const service = await mediaService((base) => [
      { stream: transcode(base, "hdr-1", "hevc") },
      { stream: transcode(base, "sdr-1", "hevc") },
    ]);

    const onHdr = playing(service.base, true);

    await eventually(() => service.negotiations.length === 1);
    onHdr.controller.dispose();

    const onSdr = playing(service.base, false);

    await eventually(() => service.negotiations.length === 2);
    onSdr.controller.dispose();

    expect(
      service.negotiations.map((negotiation) => negotiation.capabilities.hdrScreen),
    ).toStrictEqual([["hdr10", "hlg"], undefined]);
  });
});

describe("PlayerController after an HEVC stream fails", () => {
  it("negotiates once more without HEVC, plays the H.264 stream, and keeps HEVC off for the playback", async () => {
    const service = await mediaService((base) => [
      { stream: transcode(base, "hevc-1", "hevc") },
      { stream: transcode(base, "h264-1", "h264") },
      { stream: transcode(base, "h264-2", "h264") },
    ]);

    const { controller, videos } = playing(service.base);

    await failTwice(videos, 0);
    await eventually(() => videos.length === 3);

    const h264 = videos[2];

    expect(h264?.uri).toBe(playlistOf(service.base, "h264-1"));
    h264?.fireStatus("readyToPlay");
    controller.showedFrame();

    expect(controller.getSnapshot().phase).toStrictEqual(PlayerPhase.Playing());
    expect(service.negotiations.map(codecsOf)).toStrictEqual([["h264", "hevc"], ["h264"]]);

    // Another audio track later in the same playback asks without HEVC too.
    controller.selectAudio(2);
    await eventually(() => videos.length === 4);

    expect(service.negotiations.map(codecsOf)).toStrictEqual([
      ["h264", "hevc"],
      ["h264"],
      ["h264"],
    ]);
    expect(service.negotiations[2]?.audioStreamIndex).toBe(2);
    controller.dispose();
  });

  it("stops as unsupported when the H.264 stream fails as well, negotiating no further", async () => {
    const service = await mediaService((base) => [
      { stream: transcode(base, "hevc-1", "hevc") },
      { stream: transcode(base, "h264-1", "h264") },
    ]);

    const { controller, videos } = playing(service.base);

    await failTwice(videos, 0);
    await eventually(() => videos.length === 3);
    // It never played, so AVPlayer cannot decode it either: there is nothing left to drop.
    videos[2]?.fireStatus("error", "Cannot Decode");
    await eventually(() => PlayerPhase.$is("Stopped")(controller.getSnapshot().phase));

    expect(controller.getSnapshot().phase).toStrictEqual(
      PlayerPhase.Stopped({ stop: PlaybackStop.Unsupported() }),
    );
    expect(service.negotiations.map(codecsOf)).toStrictEqual([["h264", "hevc"], ["h264"]]);
    controller.dispose();
  });

  it("ignores the answer to the narrowed negotiation once the viewer seeked, and asks again", async () => {
    const service = await mediaService((base) => [
      { stream: transcode(base, "hevc-1", "hevc") },
      { stream: transcode(base, "h264-stale", "h264"), delayMs: 300 },
      { stream: transcode(base, "h264-1", "h264", 600) },
    ]);

    const { controller, videos } = playing(service.base);

    await failTwice(videos, 0);
    await eventually(() => service.negotiations.length === 2);
    controller.seek(600_000);
    await eventually(() => videos.length === 3);

    expect(videos.map((video) => video.uri)).not.toContain(playlistOf(service.base, "h264-stale"));
    expect(videos[2]?.uri).toBe(playlistOf(service.base, "h264-1"));
    expect(service.stops).toContain(idOf("h264-stale"));
    expect(service.negotiations.map(codecsOf)).toStrictEqual([
      ["h264", "hevc"],
      ["h264"],
      ["h264"],
    ]);
    controller.dispose();
  });

  it("ignores the answer to the narrowed negotiation once the player closed for another title", async () => {
    const service = await mediaService((base) => [
      { stream: transcode(base, "hevc-1", "hevc") },
      { stream: transcode(base, "h264-stale", "h264"), delayMs: 300 },
    ]);

    const { controller, videos } = playing(service.base);

    await failTwice(videos, 0);
    await eventually(() => service.negotiations.length === 2);
    controller.dispose();
    await eventually(() => service.stops.includes(idOf("h264-stale")));

    expect(videos).toHaveLength(2);
  });
});

/** Waits until `check` holds, for at most two seconds, on timers fake intervals leave real. */
const settles = async (check: () => boolean, tries = 200): Promise<void> => {
  if (check() || tries === 0) {
    expect(check()).toBe(true);

    return;
  }

  await new Promise((resolve) => setTimeout(resolve, 10));

  return settles(check, tries - 1);
};

/** What each negotiation said of the stream it replaces; null where it sent nothing. */
const reportsOf = (negotiations: ReadonlyArray<typeof NegotiateBody.Type>) =>
  negotiations.map((negotiation) => negotiation.connection ?? null);

/** The stall watchdog's interval and clock, which the controller reads from its start. */
const fakeWatchdogClock = (): void => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
};

describe("PlayerController when a stream stands still", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("on Auto, reports the stream it replaces after a stall as stalled, and the first and a seek's as not", async () => {
    fakeWatchdogClock();

    const service = await mediaService((base) => [
      { stream: copy(base, "4k-1") },
      { stream: transcode(base, "stale-1", "hevc"), delayMs: 300 },
      { stream: transcode(base, "1080-1", "hevc", 600) },
    ]);

    const { controller, videos } = playing(service.base);

    await settles(() => videos.length === 1);
    // A new stream that never shows a picture stands still while loading.
    vi.advanceTimersByTime(11_000);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(service.negotiations).toHaveLength(1);

    vi.advanceTimersByTime(1_000);
    await settles(() => service.negotiations.length === 2);
    controller.seek(600_000);
    await settles(() => videos.length === 2);

    expect(videos[1]?.uri).toBe(playlistOf(service.base, "1080-1"));
    expect(service.stops).toContain(idOf("stale-1"));
    expect(reportsOf(service.negotiations)).toStrictEqual([
      { stalled: false },
      { stalled: true },
      { stalled: false },
    ]);
    expect(service.negotiations.map((negotiation) => negotiation.quality)).toStrictEqual([
      undefined,
      undefined,
      undefined,
    ]);
    controller.dispose();
  });

  it("on Auto, starts no recovery while the stalled stream's renegotiation is in flight", async () => {
    fakeWatchdogClock();

    const service = await mediaService((base) => [
      { stream: copy(base, "4k-1") },
      { stream: transcode(base, "720-1", "hevc"), delayMs: 300 },
      { stream: transcode(base, "480-1", "hevc") },
    ]);

    const { controller, videos } = playing(service.base);

    await settles(() => videos.length === 1);
    vi.advanceTimersByTime(12_000);
    await settles(() => service.negotiations.length === 2);
    // The renegotiation takes longer than the Auto limit; the old stream stands still meanwhile.
    vi.advanceTimersByTime(20_000);
    await settles(() => videos.length === 2);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(videos[1]?.uri).toBe(playlistOf(service.base, "720-1"));
    expect(reportsOf(service.negotiations)).toStrictEqual([{ stalled: false }, { stalled: true }]);
    controller.dispose();
  });

  it("on Auto, keeps a pause made while the stalled stream's renegotiation is in flight, and plays on when asked", async () => {
    fakeWatchdogClock();

    const service = await mediaService((base) => [
      { stream: copy(base, "4k-1") },
      { stream: transcode(base, "720-1", "hevc"), delayMs: 300 },
    ]);

    const { controller, videos } = playing(service.base);

    await settles(() => videos.length === 1);
    vi.advanceTimersByTime(12_000);
    await settles(() => service.negotiations.length === 2);
    controller.port.pause();
    await settles(() => videos.length === 2);
    videos[1]?.fireStatus("readyToPlay");

    expect(videos[1]?.uri).toBe(playlistOf(service.base, "720-1"));
    expect(videos[1]?.playing).toBe(false);

    void controller.port.play();

    expect(videos[1]?.playing).toBe(true);
    expect(service.negotiations).toHaveLength(2);
    controller.dispose();
  });

  it("on Auto, waits as long as off Auto for an encode, which a slow server can make late", async () => {
    fakeWatchdogClock();

    const service = await mediaService((base) => [
      { stream: transcode(base, "1080-1", "hevc") },
      { stream: transcode(base, "1080-2", "hevc") },
    ]);

    const { controller, videos } = playing(service.base);

    await settles(() => videos.length === 1);
    vi.advanceTimersByTime(29_000);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(service.negotiations).toHaveLength(1);

    vi.advanceTimersByTime(1_000);
    await settles(() => service.negotiations.length === 2);

    expect(reportsOf(service.negotiations)).toStrictEqual([{ stalled: false }, { stalled: true }]);
    controller.dispose();
  });

  it("at a chosen quality, asks with its cap alone and waits as long as before a stall", async () => {
    fakeWatchdogClock();

    const service = await mediaService((base) => [
      { stream: transcode(base, "720-1", "hevc") },
      { stream: transcode(base, "720-2", "hevc") },
    ]);

    const { controller, videos } = playing(service.base, false, "720p");

    await settles(() => videos.length === 1);
    vi.advanceTimersByTime(29_000);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(service.negotiations).toHaveLength(1);

    vi.advanceTimersByTime(1_000);
    await settles(() => service.negotiations.length === 2);

    expect(reportsOf(service.negotiations)).toStrictEqual([null, null]);
    expect(service.negotiations.map((negotiation) => negotiation.quality)).toStrictEqual([
      { maxHeight: 720, maxBitrate: 4_000_000 },
      { maxHeight: 720, maxBitrate: 4_000_000 },
    ]);
    controller.dispose();
  });

  it("on Auto, waits the longer limit after a stall that brought back the same stream", async () => {
    fakeWatchdogClock();

    const service = await mediaService((base) => [
      { stream: copy(base, "4k-1") },
      { stream: copy(base, "4k-2"), delayMs: 200 },
      { stream: copy(base, "4k-3") },
    ]);

    const { controller, videos } = playing(service.base);

    await settles(() => videos.length === 1);
    vi.advanceTimersByTime(12_000);
    await settles(() => service.negotiations.length === 2);
    // The service ends the stream it replaces, so AVPlayer fails on it meanwhile.
    videos[0]?.fireStatus("error", "The operation could not be completed");
    await settles(() => videos.length === 2);
    // Off Auto's limit for a second recovery of a loading stream: 15 s, twice, twice again.
    vi.advanceTimersByTime(59_000);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(service.negotiations).toHaveLength(2);

    vi.advanceTimersByTime(1_000);
    await settles(() => service.negotiations.length === 3);

    expect(reportsOf(service.negotiations)).toStrictEqual([
      { stalled: false },
      { stalled: true },
      { stalled: true },
    ]);
    controller.dispose();
  });

  it.each(["loading", "ready"])(
    "keeps stall backoff when seeking while the replacement is %s",
    async (state) => {
      fakeWatchdogClock();

      const service = await mediaService((base) => [
        { stream: copy(base, "4k-1") },
        { stream: copy(base, "4k-2") },
        { stream: copy(base, "4k-3") },
      ]);

      const { controller, videos } = playing(service.base);

      try {
        await settles(() => videos.length === 1);
        videos[0]?.fireStatus("readyToPlay");
        controller.showedFrame();

        if (state === "loading") videos[0]?.fireStatus("loading");
        vi.advanceTimersByTime(8_000);
        await settles(() => videos.length === 2);
        expect(controller.getSnapshot().recovering).toBe(true);
        expect(controller.port.wantsToPlay()).toBe(true);

        if (state === "ready") videos[1]?.fireStatus("readyToPlay");
        controller.seek(12_000);
        await settles(() => videos[1]?.currentTime === 12);

        if (state === "loading") videos[1]?.fireStatus("readyToPlay");

        vi.advanceTimersByTime(1_000);
        expect(controller.getSnapshot().recovering).toBe(true);
        vi.advanceTimersByTime(28_000);
        expect(controller.getSnapshot().recovering).toBe(true);
        expect(service.negotiations).toHaveLength(2);
        vi.advanceTimersByTime(1_000);
        await settles(() => service.negotiations.length === 3);
        expect(service.negotiations.map((request) => request.startSeconds)).toEqual([0, 0, 12]);
      } finally {
        controller.dispose();
      }
    },
  );

  it("on Auto, does not restart startup while AVPlayer's buffered position keeps growing", async () => {
    fakeWatchdogClock();

    const service = await mediaService((base) => [
      { stream: copy(base, "4k-1") },
      { stream: transcode(base, "720-1", "hevc") },
    ]);

    const { controller, videos } = playing(service.base);

    try {
      await settles(() => videos.length === 1);

      const video = videos[0];

      if (video === undefined) throw new Error("expected first video");

      // Advance past AUTO_LOADING_STALL_AFTER_MS (12 s) while buffer grows steadily each second.
      for (let second = 1; second <= 18; second += 1) {
        video.bufferedPosition = second * 0.5;
        vi.advanceTimersByTime(1_000);
      }

      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(service.negotiations).toHaveLength(1);
      expect(videos).toHaveLength(1);
    } finally {
      controller.dispose();
    }
  });
});

describe("PlayerController when a quality change is refused", () => {
  it("follows an error the playing stream had meanwhile, as with no change in flight", async () => {
    const service = await mediaService((base) => [
      { stream: transcode(base, "1080-1", "hevc") },
      { refused: new TranscodeCapacityReached({ limit: 2 }), delayMs: 300 },
    ]);

    const { controller, videos } = playing(service.base, false, "1080p");

    await eventually(() => videos.length === 1);
    videos[0]?.fireStatus("readyToPlay");
    controller.selectQuality("720p");
    await eventually(() => service.negotiations.length === 2);
    // AVPlayer fails for its own reasons: a service that refuses the change keeps the stream.
    videos[0]?.fireStatus("error", "The operation could not be completed");
    // The error's recovery reloads the stream's playlist in a new player.
    await eventually(() => videos.length === 2);

    expect(videos[1]?.uri).toBe(playlistOf(service.base, "1080-1"));
    expect(controller.getSnapshot().quality).toBe("1080p");
    expect(service.negotiations.map((negotiation) => negotiation.quality)).toStrictEqual([
      { maxHeight: 1080, maxBitrate: 10_000_000 },
      { maxHeight: 720, maxBitrate: 4_000_000 },
    ]);
    controller.dispose();
  });
});
