import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";

import { type ClientDiagnosticsRequest, ViewerAction } from "@lar-media/contracts/diagnostics";
import {
  MEDIA_ROUTES,
  NegotiateResponse,
  SeekResponse,
  TranscodeCapacityReached,
  UnsupportedPlayback,
} from "@lar-media/contracts/media-playback";
import { Brand, Predicate, Result, Schema } from "effect";
import type { SubtitleTrack, VideoPlayerEvents, VideoPlayerStatus, VideoSource } from "expo-video";
import { afterEach, assert, describe, expect, it, vi } from "vitest";

import { watchNativeSubtitle } from "./airplay-subtitles";
import type { CoreStart } from "./play-session";
import { startedPlay } from "./play-session";
import { PlaybackStop } from "./policy";
import type { QualityChoice } from "./quality";

import { PlaySource, PlayerController, PlayerPhase } from "./playback-controller";
import type { StreamVideo } from "./playback-controller";

type VideoEvents = Pick<
  VideoPlayerEvents,
  | "playingChange"
  | "statusChange"
  | "playToEnd"
  | "timeUpdate"
  | "outsidePress"
  | "sourceLoad"
  | "isExternalPlaybackActiveChange"
  | "subtitleTrackChange"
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
  isExternalPlaybackActive = false;
  requestedSubtitle: SubtitleTrack | null = null;
  #selected: SubtitleTrack | null = null;
  released = false;
  /** Asked to play while loading, so it plays once ready. */
  #waitingToPlay = false;
  readonly #listeners: Listeners = {
    playingChange: new Set(),
    statusChange: new Set(),
    playToEnd: new Set(),
    timeUpdate: new Set(),
    outsidePress: new Set(),
    sourceLoad: new Set(),
    isExternalPlaybackActiveChange: new Set(),
    subtitleTrackChange: new Set(),
  };

  /** The URL the player opened. */
  readonly uri: string;

  constructor(source: VideoSource) {
    this.uri = decodeSource(source).uri;
  }

  fireAirPlay(active: boolean): void {
    this.isExternalPlaybackActive = active;

    for (const listener of this.#listeners.isExternalPlaybackActiveChange) {
      listener({ isExternalPlaybackActive: active });
    }
  }

  fireSource(...availableSubtitleTracks: Array<SubtitleTrack>): void {
    for (const listener of this.#listeners.sourceLoad) {
      listener({
        videoSource: { uri: this.uri },
        duration: 1500,
        availableAudioTracks: [],
        availableVideoTracks: [],
        availableSubtitleTracks,
      });
    }
  }

  // Expo reads back AVPlayer's selection only once the native player confirms it.
  get subtitleTrack(): SubtitleTrack | null {
    return this.#selected;
  }

  set subtitleTrack(track: SubtitleTrack | null) {
    this.requestedSubtitle = track;
  }

  confirmSubtitle(): void {
    this.#selected = this.requestedSubtitle;

    for (const listener of this.#listeners.subtitleTrackChange) {
      listener({ subtitleTrack: this.#selected });
    }
  }

  play(): void {
    if (this.status === "readyToPlay") this.#setPlaying(true);
    else this.#waitingToPlay = true;
  }

  pause(): void {
    this.#waitingToPlay = false;
    this.#setPlaying(false);
  }

  /** The viewer presses play outside the app's controls. */
  pressPlay(): void {
    this.#firePress(true);
    this.play();
  }

  /** The viewer pauses outside the app's controls. */
  pressPause(): void {
    this.#firePress(false);
    this.pause();
  }

  #firePress(plays: boolean): void {
    for (const listener of this.#listeners.outsidePress) listener({ plays, at: Date.now() + 1 });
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
    containers: Schema.Array(Schema.String),
    videoCodecs: Schema.Array(
      Schema.Struct({
        codec: Schema.String,
        dynamicRanges: Schema.optional(Schema.Array(Schema.String)),
      }),
    ),
    hdrScreen: Schema.optional(Schema.Array(Schema.String)),
  }),
  startSeconds: Schema.Finite,
  burnInSubtitle: Schema.optional(Schema.String),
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

/** The file itself, which AVPlayer opens with every track in it. */
const directFile = (base: string) => ({
  ...copy(base, "movie"),
  mode: "direct" as const,
  streamId: undefined,
  generation: undefined,
  url: `${base}/media/direct/${fileId}`,
});

/**
 * One answer of the media service to a negotiation, and how long it takes: a stream, or a refusal
 * for want of a free transcode slot or of a way to play the track.
 */
type Answer = (
  | { readonly stream: NegotiateResponse }
  | { readonly refused: TranscodeCapacityReached }
  | { readonly unplayable: UnsupportedPlayback }
) & { readonly delayMs?: number };

const encodeRefusal = Schema.encodeSync(Schema.toCodecJson(TranscodeCapacityReached));

const encodeUnplayable = Schema.encodeSync(Schema.toCodecJson(UnsupportedPlayback));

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

        if ("unplayable" in answer) {
          return reply(response, 422, JSON.stringify(encodeUnplayable(answer.unplayable)));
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
const playing = (
  base: string,
  hdrScreen = false,
  quality: QualityChoice = "auto",
  platform: "ios" | "tvos" = "ios",
  audioStreamIndex: number | null = null,
) => {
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
    platform,
  });

  const play = Result.getOrThrow(startedPlay(coreStart, base));

  controller.start(PlaySource.Streamed({ play, atMs: 0, audioStreamIndex }));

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

describe("PlayerController's subtitles from a file AVPlayer opens itself", () => {
  const inFile = { language: "en", label: "English" };

  it("turns them off on Apple TV, where the app draws them, whenever one is on", async () => {
    const service = await mediaService((base) => [{ stream: directFile(base) }]);
    const { controller, videos } = playing(service.base, false, "auto", "tvos");

    try {
      await eventually(() => videos.length === 1);
      const [video] = videos;

      assert.isDefined(video);
      video.requestedSubtitle = inFile;
      video.fireSource(inFile);
      expect(video.requestedSubtitle).toBeNull();

      video.requestedSubtitle = inFile;
      video.confirmSubtitle();
      expect(video.requestedSubtitle).toBeNull();
    } finally {
      controller.dispose();
    }
  });

  it("leaves AVPlayer's choice alone on iPhone", async () => {
    const service = await mediaService((base) => [{ stream: directFile(base) }]);
    const { controller, videos } = playing(service.base);

    try {
      await eventually(() => videos.length === 1);
      const [video] = videos;

      assert.isDefined(video);
      video.requestedSubtitle = inFile;
      video.fireSource(inFile);
      video.confirmSubtitle();
      expect(video.subtitleTrack).toEqual(inFile);
      expect(video.requestedSubtitle).toEqual(inFile);
    } finally {
      controller.dispose();
    }
  });
});

/** The audio track each negotiation asked for; undefined for the file's default. */
const askedAudio = (service: Awaited<ReturnType<typeof mediaService>>) =>
  service.negotiations.map((asked) => asked.audioStreamIndex);

describe("PlayerController's first audio track", () => {
  const refused = new TranscodeCapacityReached({ limit: 2 });

  /** Four askings two seconds apart, then one for the default. */
  const GIVES_UP = { timeout: 9000, interval: 10 };

  it("waits for a slot rather than change the track asked for", async () => {
    const service = await mediaService((base) => [{ refused }, { stream: directFile(base) }]);
    const { controller, videos } = playing(service.base, false, "auto", "ios", 2);

    try {
      await vi.waitFor(() => expect(videos).toHaveLength(1), { timeout: 4000 });
      expect(askedAudio(service)).toStrictEqual([2, 2]);
    } finally {
      controller.dispose();
    }
  });

  it("does not ask again for a track the server cannot play", async () => {
    const unplayable = new UnsupportedPlayback({ reason: "audio-track-not-found" });

    const service = await mediaService((base) => [
      { unplayable },
      { refused },
      { stream: directFile(base) },
    ]);

    const { controller, videos } = playing(service.base, false, "auto", "tvos", 2);

    try {
      await vi.waitFor(() => expect(videos).toHaveLength(1), { timeout: 4000 });
      expect(askedAudio(service)).toStrictEqual([2, undefined, undefined]);
    } finally {
      controller.dispose();
    }
  });

  it("plays the file's default only in place of stopping, and a retry asks for the track again", async () => {
    const full = [{ refused }, { refused }, { refused }, { refused }];

    const [freeing, staying] = await Promise.all([
      mediaService((base) => [...full, { stream: directFile(base) }]),
      mediaService((base) => [...full, { refused }, { stream: directFile(base) }]),
    ]);

    const film = playing(freeing.base, false, "auto", "tvos", 2);
    const stopped = playing(staying.base, false, "auto", "tvos", 2);

    try {
      await vi.waitFor(() => {
        expect(film.videos).toHaveLength(1);
        expect(PlayerPhase.$is("Stopped")(stopped.controller.getSnapshot().phase)).toBe(true);
      }, GIVES_UP);
      expect(askedAudio(freeing)).toStrictEqual([2, 2, 2, 2, undefined]);
      expect(askedAudio(staying)).toStrictEqual([2, 2, 2, 2, undefined]);

      stopped.controller.retry();
      await eventually(() => stopped.videos.length === 1);
      expect(askedAudio(staying).at(-1)).toBe(2);
    } finally {
      film.controller.dispose();
      stopped.controller.dispose();
    }
  }, 15_000);
});

describe("PlayerController's AirPlay subtitles", () => {
  const native = { language: "en", label: "English" };

  const text = {
    id: "e3",
    source: "embedded",
    codec: "subrip",
    kind: "text",
    language: "eng",
    forced: false,
    hearingImpaired: false,
    default: false,
  } as const;

  const movie = (base: string) => ({
    ...copy(base, "movie"),
    url: `${playlistOf(base, "movie")}?ticket=${coreStart.ticket}`,
    subtitles: [{ ...text, url: `${base}/media/subtitles/${fileId}/e3.vtt` }],
  });

  const burned = (base: string) => ({
    ...transcode(base, "burned", "h264"),
    subtitles: movie(base).subtitles,
    burnedInSubtitle: text.id,
  });

  it("keeps native subtitles when AVPlayer selected the default before Expo loaded the source", () => {
    class AutoSelectedVideo extends TestVideo {
      override get subtitleTrack() {
        return super.subtitleTrack;
      }

      override set subtitleTrack(track: SubtitleTrack | null) {
        if (track === this.requestedSubtitle) return;

        super.subtitleTrack = track;
        this.confirmSubtitle();
      }
    }

    vi.useFakeTimers();
    const video = new AutoSelectedVideo({ uri: "https://example.test/index.m3u8" });

    video.requestedSubtitle = native;
    const fallback = vi.fn();
    const stop = watchNativeSubtitle(video, fallback);

    try {
      video.fireSource(native);
      vi.advanceTimersByTime(5_000);
      expect(fallback).not.toHaveBeenCalled();
      expect(video.subtitleTrack).toEqual(native);
    } finally {
      stop();
      vi.useRealTimers();
    }
  });

  it("requests burn-in only once if the source has no subtitles after the player is ready", () => {
    vi.useFakeTimers();
    const video = new TestVideo({ uri: "https://example.test/index.m3u8" });
    const fallback = vi.fn();
    const stop = watchNativeSubtitle(video, fallback);

    try {
      video.fireStatus("readyToPlay");
      video.fireSource();
      vi.advanceTimersByTime(5_000);
      expect(fallback).toHaveBeenCalledTimes(1);
    } finally {
      stop();
      vi.useRealTimers();
    }
  });

  it("sends the selected download and timing to the TV and restores the paused local overlay", async () => {
    const service = await mediaService((base) => [{ stream: movie(base) }]);
    const { controller, videos } = playing(service.base);

    const track = {
      id: "d" + "b".repeat(32),
      providerId: 1043,
      title: "Second English.srt",
      language: "en",
      hearingImpaired: false,
    };

    try {
      await eventually(() => videos.length === 1);
      controller.updateSubtitle({ fileId, track });
      controller.setSubtitleDelay(-500);
      expect(controller.getSnapshot().subtitleDelivery).toBe("overlay");
      const local = videos[0];

      assert.isDefined(local);
      local.fireStatus("readyToPlay");
      local.bufferedPosition = 90;
      controller.seek(42_000);
      controller.port.pause();
      local.fireAirPlay(true);
      const tv = videos[1];

      assert.isDefined(tv);
      const query = new URL(tv.uri).searchParams;

      expect(query.get("ticket")).toBe(coreStart.ticket);
      expect(query.get("subtitle")).toBe(track.id);
      expect(query.get("subtitleDelayMs")).toBe("-500");
      tv.fireAirPlay(true);
      tv.fireSource(native);
      expect(tv.requestedSubtitle).toEqual(native);
      tv.confirmSubtitle();
      tv.fireStatus("readyToPlay");
      expect(tv.currentTime).toBe(42);
      expect(tv.playing).toBe(false);
      expect(controller.getSnapshot().subtitleDelivery).toBe("native");

      controller.selectSubtitle(text.id);
      const switched = videos[2];

      assert.isDefined(switched);
      expect(new URL(switched.uri).searchParams.get("subtitle")).toBe(text.id);
      tv.fireSource();
      tv.fireAirPlay(false);
      switched.fireAirPlay(true);
      switched.fireSource(native);
      switched.confirmSubtitle();
      expect(controller.getSnapshot().subtitleDelivery).toBe("native");
      switched.fireAirPlay(false);
      expect(controller.getSnapshot()).toMatchObject({
        subtitleDelivery: "overlay",
        subtitleId: text.id,
        subtitleDelayMs: 0,
      });
      expect(videos.at(-1)?.uri).toBe(movie(service.base).url);
      expect(service.negotiations).toHaveLength(1);
    } finally {
      controller.dispose();
    }
  });

  it("restores the overlay if the TV disconnects between players without a route event", async () => {
    const service = await mediaService((base) => [{ stream: movie(base) }]);
    const { controller, videos } = playing(service.base);

    try {
      await eventually(() => videos.length === 1);
      controller.selectSubtitle(text.id);
      videos[0]?.fireAirPlay(true);
      const replacement = videos[1];

      assert.isDefined(replacement);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      replacement.fireSource(native);
      replacement.confirmSubtitle();
      replacement.fireStatus("readyToPlay");
      vi.advanceTimersByTime(5_000);
      expect(controller.getSnapshot().subtitleDelivery).toBe("overlay");
      expect(videos.at(-1)?.uri).toBe(movie(service.base).url);
      expect(service.negotiations).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      controller.dispose();
    }
  });

  it("requests HLS for a direct file only after selecting text on AirPlay", async () => {
    const service = await mediaService((base) => [
      {
        stream: {
          ...movie(base),
          mode: "direct",
          streamId: undefined,
          generation: undefined,
          url: `${base}/media/direct/${fileId}`,
        },
      },
      { stream: movie(base) },
    ]);

    const { controller, videos } = playing(service.base);

    try {
      await eventually(() => videos.length === 1);
      videos[0]?.fireAirPlay(true);
      controller.selectSubtitle(text.id);
      await eventually(() => videos.length === 2);
      expect(service.negotiations[0]?.capabilities.containers).toContain("mp4");
      expect(service.negotiations[1]?.capabilities.containers).toEqual([]);
      expect(service.negotiations[1]?.burnInSubtitle).toBeUndefined();
      expect(videos[1]?.uri).toContain("subtitle=e3");
      controller.selectSubtitle(null);
      expect(controller.getSnapshot().subtitleDelivery).toBe("off");
      expect(videos.at(-1)?.uri).not.toContain("subtitle=");
    } finally {
      controller.dispose();
    }
  });

  it("selects the same native rendition after a seek replaces the playlist", async () => {
    const service = await mediaService((base) => [{ stream: movie(base) }]);
    const { controller, videos } = playing(service.base);

    try {
      await eventually(() => videos.length === 1);
      controller.selectSubtitle(text.id);
      videos[0]?.fireAirPlay(true);
      videos[1]?.fireSource(native);
      videos[1]?.confirmSubtitle();
      const stream = movie(service.base);
      const url = stream.url.replace("/1/index", "/2/index");

      service.streams.set(idOf("movie"), { ...stream, url, generation: 2 });
      controller.seek(600_000);
      await eventually(() => videos.length === 3);
      const next = videos[2];

      assert.isDefined(next);
      expect(next.uri).toBe(`${url}&subtitle=e3`);
      expect(next.currentTime).toBe(600);
      next.fireSource(native);
      expect(next.requestedSubtitle).toEqual(native);
      next.confirmSubtitle();
      expect(service.negotiations).toHaveLength(1);
    } finally {
      controller.dispose();
    }
  });

  it("starts AirPlay at a pending seek target without reloading the outgoing playlist", async () => {
    const service = await mediaService((base) => [
      { stream: movie(base) },
      { stream: { ...copy(base, "resumed", 600), subtitles: movie(base).subtitles } },
    ]);

    const { controller, videos } = playing(service.base);

    try {
      await eventually(() => videos.length === 1);
      controller.selectSubtitle(text.id);
      controller.seek(600_000);
      videos[0]?.fireAirPlay(true);
      await eventually(() => videos.length === 2);
      expect(service.negotiations[1]?.startSeconds).toBe(600);
      expect(videos[1]?.uri).toBe(`${playlistOf(service.base, "resumed")}?subtitle=e3`);
      expect(videos[1]?.currentTime).toBe(600);
    } finally {
      controller.dispose();
    }
  });

  it.each(["absent", "ambiguous", "unconfirmed", "failed", "manual"])(
    "burns the chosen track once and removes it on disconnect (%s)",
    async (reason) => {
      const service = await mediaService((base) => [
        { stream: movie(base) },
        { stream: burned(base) },
        { stream: movie(base) },
      ]);

      const { controller, videos } = playing(service.base);

      try {
        await eventually(() => videos.length === 1);
        controller.selectSubtitle(text.id);
        videos[0]?.fireAirPlay(true);
        const tv = videos[1];

        assert.isDefined(tv);
        tv.fireAirPlay(true);

        if (reason === "absent") tv.fireSource();

        if (reason === "ambiguous") tv.fireSource(native, { ...native, label: "English SDH" });

        if (reason === "failed") tv.fireStatus("error", "Unable to load playlist");

        if (reason === "manual") {
          tv.fireSource(native);
          tv.confirmSubtitle();
          expect(controller.setSubtitleBurnIn(true)).toBe(true);
        }

        if (reason === "unconfirmed") {
          vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
          tv.fireSource(native);
          vi.advanceTimersByTime(5_000);
          vi.useRealTimers();
        }

        await eventually(() => videos.length === 3);
        const fallback = videos[2];

        assert.isDefined(fallback);
        fallback.fireAirPlay(true);
        fallback.fireSource();
        expect(fallback.uri).toBe(playlistOf(service.base, "burned"));
        expect(controller.getSnapshot().subtitleDelivery).toBe("burn");
        fallback.fireAirPlay(false);
        await eventually(() => videos.length === 4);
        expect(service.negotiations.map((body) => body.burnInSubtitle)).toEqual([
          undefined,
          text.id,
          undefined,
        ]);
        expect(controller.getSnapshot().subtitleDelivery).toBe("overlay");
      } finally {
        vi.useRealTimers();
        controller.dispose();
      }
    },
  );

  it("keeps a styled track burned in when AirPlay starts and ends", async () => {
    const subtitles = [{ ...text, codec: "ass" }];

    const service = await mediaService((base) => [
      { stream: { ...movie(base), subtitles } },
      { stream: { ...burned(base), subtitles } },
    ]);

    const { controller, videos } = playing(service.base);

    try {
      await eventually(() => videos.length === 1);
      controller.selectSubtitle(text.id);
      await eventually(() => videos.length === 2);
      expect(service.negotiations[1]?.burnInSubtitle).toBe(text.id);
      videos[1]?.fireAirPlay(true);
      expect(controller.getSnapshot().subtitleDelivery).toBe("burn");
      videos[1]?.fireAirPlay(false);
      expect(controller.getSnapshot().subtitleDelivery).toBe("burn");
      expect(videos).toHaveLength(2);
    } finally {
      controller.dispose();
    }
  });

  it("keeps the actual burned track selected when both ways to switch fail", async () => {
    const styled = { ...text, id: "e4", codec: "ass" };
    const subtitles = [text, styled];
    const refused = new TranscodeCapacityReached({ limit: 2 });

    const service = await mediaService((base) => [
      { stream: { ...movie(base), subtitles } },
      { stream: { ...burned(base), subtitles, burnedInSubtitle: styled.id } },
      { refused },
      { refused },
    ]);

    const { controller, videos } = playing(service.base);

    try {
      await eventually(() => videos.length === 1);
      videos[0]?.fireAirPlay(true);
      controller.selectSubtitle(styled.id);
      await eventually(() => videos.length === 2);
      videos[1]?.fireAirPlay(true);
      controller.selectSubtitle(text.id);
      await eventually(() => service.negotiations.length === 4);
      await eventually(() => controller.getSnapshot().subtitleId === styled.id);
      expect(controller.getSnapshot().subtitleDelivery).toBe("burn");
      expect(videos).toHaveLength(2);
    } finally {
      controller.dispose();
    }
  });

  it("keeps the playlist reached by a seek when AirPlay burn-in is refused", async () => {
    const refused = new TranscodeCapacityReached({ limit: 2 });

    const service = await mediaService((base) => [
      { stream: movie(base) },
      { refused, delayMs: 300 },
      { refused },
    ]);

    const { controller, videos } = playing(service.base);

    try {
      await eventually(() => videos.length === 1);
      controller.selectSubtitle(text.id);
      videos[0]?.fireAirPlay(true);
      videos[1]?.fireSource();
      await eventually(() => service.negotiations.length === 2);

      const stream = movie(service.base);
      const url = stream.url.replace("/1/index", "/2/index");

      service.streams.set(idOf("movie"), { ...stream, url, generation: 2 });
      controller.seek(600_000);
      await eventually(() => videos[2]?.uri === url);
      await eventually(() => controller.getSnapshot().subtitleDelivery === "unavailable");
      expect(videos.at(-1)?.uri).toBe(url);
      expect(videos.at(-1)?.currentTime).toBe(600);
    } finally {
      controller.dispose();
    }
  });

  it("keeps the stream playable when the server has no capacity to burn subtitles", async () => {
    const service = await mediaService((base) => [
      { stream: movie(base) },
      { refused: new TranscodeCapacityReached({ limit: 2 }) },
    ]);

    const { controller, videos } = playing(service.base);

    try {
      await eventually(() => videos.length === 1);
      controller.selectSubtitle(text.id);
      videos[0]?.fireAirPlay(true);
      videos[1]?.fireSource();
      await eventually(() => controller.getSnapshot().subtitleDelivery === "unavailable");
      videos.at(-1)?.fireStatus("readyToPlay");
      expect(videos.at(-1)?.playing).toBe(true);
      expect(service.negotiations).toHaveLength(2);
    } finally {
      controller.dispose();
    }
  });
});

describe("PlayerController's manual subtitle burn-in", () => {
  const native = { language: "en", label: "English" };

  const text = {
    id: "e3",
    source: "embedded",
    codec: "subrip",
    kind: "text",
    language: "eng",
    forced: false,
    hearingImpaired: false,
    default: false,
  } as const;

  const secondText = {
    ...text,
    id: "e5",
    language: "fra",
  } as const;

  const styled = {
    ...text,
    id: "e4",
    codec: "ass",
  } as const;

  const bitmap = {
    ...text,
    id: "e6",
    codec: "hdmv_pgs_subtitle",
    kind: "bitmap",
  } as const;

  const movie = (
    base: string,
    extraSubtitles: ReadonlyArray<
      typeof text | typeof secondText | typeof styled | typeof bitmap
    > = [],
  ) => ({
    ...copy(base, "movie"),
    url: `${playlistOf(base, "movie")}?ticket=${coreStart.ticket}`,
    subtitles: [
      { ...text, url: `${base}/media/subtitles/${fileId}/e3.vtt` },
      ...extraSubtitles.map((track) =>
        track.kind === "text"
          ? { ...track, url: `${base}/media/subtitles/${fileId}/${track.id}.vtt` }
          : track,
      ),
    ],
  });

  const burned = (
    base: string,
    trackId: string = text.id,
    startSeconds = 0,
    extraSubtitles: ReadonlyArray<
      typeof text | typeof secondText | typeof styled | typeof bitmap
    > = [],
  ) => ({
    ...transcode(base, "burned", "h264", startSeconds),
    subtitles: movie(base, extraSubtitles).subtitles,
    burnedInSubtitle: trackId,
  });

  it("burns in locally at the current position, hides and locks timing, then unburns and restores timing", async () => {
    const service = await mediaService((base) => [
      { stream: movie(base) },
      { stream: burned(base, text.id, 42) },
      { stream: { ...movie(base), startSeconds: 95 } },
    ]);

    const { controller, videos } = playing(service.base);

    try {
      await eventually(() => videos.length === 1);
      controller.selectSubtitle(text.id);
      controller.setSubtitleDelay(-500);
      expect(controller.getSnapshot()).toMatchObject({
        subtitleId: text.id,
        subtitleDelivery: "overlay",
        subtitleDelayMs: -500,
      });

      const initial = videos[0];

      assert.isDefined(initial);
      initial.fireStatus("readyToPlay");
      initial.bufferedPosition = 120;
      controller.seek(42_000);

      expect(controller.setSubtitleBurnIn(true)).toBe(true);
      expect(controller.setSubtitleBurnIn(true)).toBe(false);
      await eventually(() => videos.length === 2);

      expect(service.negotiations[1]).toMatchObject({
        burnInSubtitle: text.id,
        startSeconds: 42,
      });
      expect(controller.getSnapshot()).toMatchObject({
        subtitleId: text.id,
        subtitleDelivery: "burn",
        subtitleDelayMs: 0,
        subtitleBurnError: null,
      });

      controller.setSubtitleDelay(1_000);
      expect(controller.getSnapshot().subtitleDelayMs).toBe(0);

      const burnedVideo = videos[1];

      assert.isDefined(burnedVideo);
      burnedVideo.fireStatus("readyToPlay");
      burnedVideo.bufferedPosition = 120;
      controller.seek(95_000);

      expect(controller.setSubtitleBurnIn(false)).toBe(true);
      expect(controller.setSubtitleBurnIn(false)).toBe(false);
      await eventually(() => videos.length === 3);

      expect(service.negotiations[2]?.burnInSubtitle).toBeUndefined();
      expect(service.negotiations[2]?.startSeconds).toBe(95);
      expect(controller.getSnapshot()).toMatchObject({
        subtitleId: text.id,
        subtitleDelivery: "overlay",
        subtitleDelayMs: -500,
        subtitleBurnError: null,
      });

      controller.setSubtitleDelay(300);
      expect(controller.getSnapshot().subtitleDelayMs).toBe(300);
    } finally {
      controller.dispose();
    }
  });

  it("burns in on AirPlay and unburns back to AirPlay native subtitles", async () => {
    const service = await mediaService((base) => [
      { stream: movie(base) },
      { stream: burned(base) },
      { stream: movie(base) },
    ]);

    const { controller, videos } = playing(service.base);

    try {
      await eventually(() => videos.length === 1);
      controller.selectSubtitle(text.id);
      videos[0]?.fireAirPlay(true);
      const tv = videos[1];

      assert.isDefined(tv);
      tv.fireAirPlay(true);
      tv.fireSource(native);
      tv.confirmSubtitle();
      expect(controller.getSnapshot().subtitleDelivery).toBe("native");

      expect(controller.setSubtitleBurnIn(true)).toBe(true);
      await eventually(() => videos.length === 3);
      const burnedTv = videos[2];

      assert.isDefined(burnedTv);
      burnedTv.fireAirPlay(true);
      expect(service.negotiations[1]?.burnInSubtitle).toBe(text.id);
      expect(controller.getSnapshot().subtitleDelivery).toBe("burn");

      expect(controller.setSubtitleBurnIn(false)).toBe(true);
      await eventually(() => videos.length === 4);
      const nativeAgain = videos[3];

      assert.isDefined(nativeAgain);
      expect(service.negotiations[2]?.burnInSubtitle).toBeUndefined();
      expect(service.negotiations[2]?.capabilities.containers).toEqual([]);
      expect(new URL(nativeAgain.uri).searchParams.get("subtitle")).toBe(text.id);
      expect(controller.getSnapshot().subtitleDelivery).toBe("native");
    } finally {
      controller.dispose();
    }
  });

  it("retries burn-in manually from unavailable on AirPlay once capacity is available", async () => {
    const service = await mediaService((base) => [
      { stream: movie(base) },
      { refused: new TranscodeCapacityReached({ limit: 2 }) },
      { stream: burned(base) },
    ]);

    const { controller, videos } = playing(service.base);

    try {
      await eventually(() => videos.length === 1);
      controller.selectSubtitle(text.id);
      videos[0]?.fireAirPlay(true);
      const tv = videos[1];

      assert.isDefined(tv);
      tv.fireAirPlay(true);
      tv.fireSource();
      await eventually(() => controller.getSnapshot().subtitleDelivery === "unavailable");

      expect(controller.setSubtitleBurnIn(true)).toBe(true);
      await eventually(
        () => controller.getSnapshot().playback?.stream.burnedInSubtitle === text.id,
      );
      expect(service.negotiations[2]?.burnInSubtitle).toBe(text.id);
      expect(controller.getSnapshot()).toMatchObject({
        subtitleId: text.id,
        subtitleDelivery: "burn",
        subtitleBurnError: null,
      });
    } finally {
      controller.dispose();
    }
  });

  it("keeps local burn-in when AirPlay connects and unburns to overlay when AirPlay disconnects", async () => {
    const service = await mediaService((base) => [
      { stream: movie(base) },
      { stream: burned(base) },
      { stream: movie(base) },
    ]);

    const { controller, videos } = playing(service.base);

    try {
      await eventually(() => videos.length === 1);
      controller.selectSubtitle(text.id);
      expect(controller.setSubtitleBurnIn(true)).toBe(true);
      await eventually(() => videos.length === 2);

      videos[1]?.fireAirPlay(true);
      expect(controller.getSnapshot().subtitleDelivery).toBe("burn");
      expect(service.negotiations).toHaveLength(2);
      expect(videos).toHaveLength(2);

      videos[1]?.fireAirPlay(false);
      await eventually(() => videos.length === 3);
      expect(service.negotiations.map((body) => body.burnInSubtitle)).toEqual([
        undefined,
        text.id,
        undefined,
      ]);
      expect(controller.getSnapshot().subtitleDelivery).toBe("overlay");
    } finally {
      controller.dispose();
    }
  });

  it.each([
    ["bitmap", bitmap],
    ["styled", styled],
  ] as const)("refuses to toggle burn-in for mandatory %s tracks", async (_kind, track) => {
    const service = await mediaService((base) => [
      { stream: movie(base, [track]) },
      { stream: burned(base, track.id, 0, [track]) },
    ]);

    const { controller, videos } = playing(service.base);

    try {
      await eventually(() => videos.length === 1);
      controller.selectSubtitle(track.id);
      await eventually(() => videos.length === 2);
      expect(controller.getSnapshot().subtitleDelivery).toBe("burn");

      expect(controller.setSubtitleBurnIn(false)).toBe(false);
      expect(controller.setSubtitleBurnIn(true)).toBe(false);
      expect(service.negotiations).toHaveLength(2);
      expect(controller.getSnapshot()).toMatchObject({
        subtitleId: track.id,
        subtitleDelivery: "burn",
      });
    } finally {
      controller.dispose();
    }
  });

  it("refuses burn-in for a kept offline download and keeps overlay delivery", () => {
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
      quality: "auto",
      intentAt: null,
      play: true,
      background: false,
      hdrScreen: false,
    });

    const play = Result.getOrThrow(startedPlay(coreStart, "https://offline.local"));

    try {
      controller.start(
        PlaySource.Kept({
          playback: {
            started: play.started,
            stream: {
              ...movie("https://offline.local"),
              mode: "direct",
              streamId: undefined,
              generation: undefined,
              url: "file:///kept/movie.mp4",
            },
          },
        }),
      );

      controller.selectSubtitle(text.id);
      expect(controller.getSnapshot().subtitleDelivery).toBe("overlay");
      expect(controller.setSubtitleBurnIn(true)).toBe(false);
      expect(controller.getSnapshot().subtitleDelivery).toBe("overlay");
      expect(videos).toHaveLength(1);
    } finally {
      controller.dispose();
    }
  });

  it("keeps burn-in when re-selecting the active track and unburns when switching tracks or turning off", async () => {
    const service = await mediaService((base) => [
      { stream: movie(base, [secondText]) },
      { stream: burned(base, text.id, 0, [secondText]) },
      { stream: movie(base, [secondText]) },
      { stream: burned(base, secondText.id, 0, [secondText]) },
      { stream: movie(base, [secondText]) },
    ]);

    const { controller, videos } = playing(service.base);

    try {
      await eventually(() => videos.length === 1);
      controller.selectSubtitle(text.id);
      expect(controller.setSubtitleBurnIn(true)).toBe(true);
      await eventually(() => videos.length === 2);

      // Re-selecting the active track keeps burn-in without renegotiating.
      controller.selectSubtitle(text.id);
      expect(controller.getSnapshot()).toMatchObject({
        subtitleId: text.id,
        subtitleDelivery: "burn",
      });
      expect(service.negotiations).toHaveLength(2);

      // Switching to another plain text track unburns to overlay.
      controller.selectSubtitle(secondText.id);
      await eventually(() => videos.length === 3);
      expect(service.negotiations[2]?.burnInSubtitle).toBeUndefined();
      expect(controller.getSnapshot()).toMatchObject({
        subtitleId: secondText.id,
        subtitleDelivery: "overlay",
      });

      // Burning in again and then turning subtitles off unburns to off.
      expect(controller.setSubtitleBurnIn(true)).toBe(true);
      await eventually(() => videos.length === 4);
      controller.selectSubtitle(null);
      await eventually(() => videos.length === 5);
      expect(service.negotiations[4]?.burnInSubtitle).toBeUndefined();
      expect(controller.getSnapshot()).toMatchObject({
        subtitleId: null,
        subtitleDelivery: "off",
      });
    } finally {
      controller.dispose();
    }
  });

  it("reverts local manual burn-in on capacity refusal, exposes an error, and clears it on the next subtitle action", async () => {
    const service = await mediaService((base) => [
      { stream: movie(base, [secondText]) },
      { refused: new TranscodeCapacityReached({ limit: 2 }) },
    ]);

    const { controller, videos } = playing(service.base);

    try {
      await eventually(() => videos.length === 1);
      controller.selectSubtitle(text.id);
      expect(controller.setSubtitleBurnIn(true)).toBe(true);
      await eventually(() => controller.getSnapshot().subtitleBurnError !== null);

      expect(controller.getSnapshot()).toMatchObject({
        subtitleId: text.id,
        subtitleDelivery: "overlay",
        subtitleBurnError: "Couldn’t burn subtitles into the video",
      });
      expect(videos).toHaveLength(1);

      controller.selectSubtitle(secondText.id);
      expect(controller.getSnapshot()).toMatchObject({
        subtitleId: secondText.id,
        subtitleDelivery: "overlay",
        subtitleBurnError: null,
      });
    } finally {
      controller.dispose();
    }
  });

  it("clears subtitleBurnError when re-selecting the active track", async () => {
    const service = await mediaService((base) => [
      { stream: movie(base) },
      { refused: new TranscodeCapacityReached({ limit: 2 }) },
    ]);

    const { controller, videos } = playing(service.base);

    try {
      await eventually(() => videos.length === 1);
      controller.selectSubtitle(text.id);
      expect(controller.setSubtitleBurnIn(true)).toBe(true);
      await eventually(() => controller.getSnapshot().subtitleBurnError !== null);

      controller.selectSubtitle(text.id);
      expect(controller.getSnapshot()).toMatchObject({
        subtitleId: text.id,
        subtitleDelivery: "overlay",
        subtitleBurnError: null,
      });
    } finally {
      controller.dispose();
    }
  });

  it("reconciles overlapping burn-in and audio refusals against the loaded stream", async () => {
    const service = await mediaService((base) => [
      { stream: { ...movie(base), audio: { streamIndex: 1, codec: "aac", channels: 2 } } },
      { refused: new TranscodeCapacityReached({ limit: 2 }), delayMs: 250 },
      { refused: new TranscodeCapacityReached({ limit: 2 }) },
    ]);

    const { controller, videos } = playing(service.base);

    try {
      await eventually(() => videos.length === 1);
      controller.selectSubtitle(text.id);
      expect(controller.setSubtitleBurnIn(true)).toBe(true);
      controller.selectAudio(2);

      await eventually(() => service.negotiations.length === 3);
      await eventually(() => controller.getSnapshot().audioStreamIndex === 1);

      expect(controller.getSnapshot()).toMatchObject({
        audioStreamIndex: 1,
        subtitleId: text.id,
        subtitleDelivery: "overlay",
        subtitleBurnError: null,
      });
    } finally {
      controller.dispose();
    }
  });

  it("keeps overlay delivery without an inverted error when rapid local burn on then off is refused", async () => {
    const service = await mediaService((base) => [
      { stream: movie(base) },
      { stream: burned(base), delayMs: 250 },
      { refused: new TranscodeCapacityReached({ limit: 2 }) },
    ]);

    const { controller, videos } = playing(service.base);

    try {
      await eventually(() => videos.length === 1);
      controller.selectSubtitle(text.id);
      expect(controller.setSubtitleBurnIn(true)).toBe(true);
      expect(controller.setSubtitleBurnIn(false)).toBe(true);

      await eventually(() => service.negotiations.length === 3);
      await new Promise((resolve) => setTimeout(resolve, 60));

      expect(controller.getSnapshot()).toMatchObject({
        subtitleId: text.id,
        subtitleDelivery: "overlay",
        subtitleBurnError: null,
      });
    } finally {
      controller.dispose();
    }
  });

  it("does not trigger AirPlay fallback burn when rapid AirPlay burn on then off is refused", async () => {
    const service = await mediaService((base) => [
      { stream: movie(base) },
      { stream: burned(base), delayMs: 250 },
      { refused: new TranscodeCapacityReached({ limit: 2 }) },
    ]);

    const { controller, videos } = playing(service.base);

    try {
      await eventually(() => videos.length === 1);
      controller.selectSubtitle(text.id);
      videos[0]?.fireAirPlay(true);
      const tv = videos[1];

      assert.isDefined(tv);
      tv.fireAirPlay(true);
      tv.fireSource(native);
      tv.confirmSubtitle();

      expect(controller.setSubtitleBurnIn(true)).toBe(true);
      expect(controller.setSubtitleBurnIn(false)).toBe(true);

      await eventually(() => service.negotiations.length === 3);
      await new Promise((resolve) => setTimeout(resolve, 60));

      expect(service.negotiations).toHaveLength(3);
      expect(controller.getSnapshot()).toMatchObject({
        subtitleId: text.id,
        subtitleDelivery: "native",
        subtitleBurnError: null,
      });
    } finally {
      controller.dispose();
    }
  });

  it("falls back to client delivery instead of turning subtitles off when restoring burn-in hits capacity", async () => {
    const service = await mediaService((base) => [
      { stream: movie(base) },
      { refused: new TranscodeCapacityReached({ limit: 2 }) },
    ]);

    const { controller, videos } = playing(service.base);

    try {
      await eventually(() => videos.length === 1);
      controller.selectSubtitle(text.id, { burnIn: true });
      await eventually(() => controller.getSnapshot().subtitleDelivery === "overlay");

      expect(controller.getSnapshot()).toMatchObject({
        subtitleId: text.id,
        subtitleDelivery: "overlay",
        subtitleBurnError: null,
      });
    } finally {
      controller.dispose();
    }
  });

  it("re-evaluates AirPlay route and loads native TV subtitles when AirPlay connects during a refused manual burn", async () => {
    const service = await mediaService((base) => [
      { stream: movie(base) },
      { refused: new TranscodeCapacityReached({ limit: 2 }), delayMs: 80 },
    ]);

    const { controller, videos } = playing(service.base);

    try {
      await eventually(() => videos.length === 1);
      controller.selectSubtitle(text.id);
      expect(controller.setSubtitleBurnIn(true)).toBe(true);

      // AirPlay connects while the manual burn-in request is still in flight.
      videos[0]?.fireAirPlay(true);

      await eventually(() => videos.length === 2);

      expect(videos[1]?.uri).toContain("subtitle=e3");
      expect(controller.getSnapshot()).toMatchObject({
        subtitleId: text.id,
        subtitleDelivery: "native",
        subtitleBurnError: "Couldn’t burn subtitles into the video",
      });
    } finally {
      controller.dispose();
    }
  });

  it("preserves saved subtitle delay across a refused track switch from a burned-in subtitle", async () => {
    const service = await mediaService((base) => [
      { stream: movie(base, [secondText]) },
      { stream: burned(base, text.id, 0, [secondText]) },
      { refused: new TranscodeCapacityReached({ limit: 2 }) },
      { stream: movie(base, [secondText]) },
    ]);

    const { controller, videos } = playing(service.base);

    try {
      await eventually(() => videos.length === 1);
      controller.selectSubtitle(text.id);
      controller.setSubtitleDelay(1_200);
      expect(controller.getSnapshot().subtitleDelayMs).toBe(1_200);

      expect(controller.setSubtitleBurnIn(true)).toBe(true);
      await eventually(() => videos.length === 2);
      expect(controller.getSnapshot().subtitleDelayMs).toBe(0);

      // Switching to another text track fails; rollback keeps text.id and restores its saved delay.
      controller.selectSubtitle(secondText.id);
      await eventually(() => service.negotiations.length === 3);
      await new Promise((resolve) => setTimeout(resolve, 60));

      expect(controller.getSnapshot()).toMatchObject({
        subtitleId: text.id,
        subtitleDelivery: "burn",
      });

      expect(controller.setSubtitleBurnIn(false)).toBe(true);
      await eventually(() => videos.length === 3);
      expect(controller.getSnapshot()).toMatchObject({
        subtitleId: text.id,
        subtitleDelivery: "overlay",
        subtitleDelayMs: 1_200,
      });
    } finally {
      controller.dispose();
    }
  });

  it("reverts AirPlay manual burn-in to native with an error when capacity is refused", async () => {
    const service = await mediaService((base) => [
      { stream: movie(base) },
      { refused: new TranscodeCapacityReached({ limit: 2 }) },
    ]);

    const { controller, videos } = playing(service.base);

    try {
      await eventually(() => videos.length === 1);
      controller.selectSubtitle(text.id);
      videos[0]?.fireAirPlay(true);
      const tv = videos[1];

      assert.isDefined(tv);
      tv.fireAirPlay(true);
      tv.fireSource(native);
      tv.confirmSubtitle();

      expect(controller.setSubtitleBurnIn(true)).toBe(true);
      await eventually(() => controller.getSnapshot().subtitleBurnError !== null);

      expect(controller.getSnapshot()).toMatchObject({
        subtitleId: text.id,
        subtitleDelivery: "native",
        subtitleBurnError: "Couldn’t burn subtitles into the video",
      });
      expect(service.negotiations).toHaveLength(2);
      expect(videos).toHaveLength(2);
    } finally {
      controller.dispose();
    }
  });

  it("reverts AirPlay manual unburn to burn with an error and issues no extra negotiation", async () => {
    const service = await mediaService((base) => [
      { stream: movie(base) },
      { stream: burned(base) },
      { refused: new TranscodeCapacityReached({ limit: 2 }) },
    ]);

    const { controller, videos } = playing(service.base);

    try {
      await eventually(() => videos.length === 1);
      controller.selectSubtitle(text.id);
      videos[0]?.fireAirPlay(true);
      const tv = videos[1];

      assert.isDefined(tv);
      tv.fireAirPlay(true);
      tv.fireSource(native);
      tv.confirmSubtitle();

      expect(controller.setSubtitleBurnIn(true)).toBe(true);
      await eventually(() => videos.length === 3);
      videos[2]?.fireAirPlay(true);

      expect(controller.setSubtitleBurnIn(false)).toBe(true);
      await eventually(() => controller.getSnapshot().subtitleBurnError !== null);

      expect(controller.getSnapshot()).toMatchObject({
        subtitleId: text.id,
        subtitleDelivery: "burn",
        subtitleBurnError: "Couldn’t switch back to AirPlay subtitles",
      });
      expect(service.negotiations).toHaveLength(3);
      expect(videos).toHaveLength(3);
    } finally {
      controller.dispose();
    }
  });

  it("restores manual burn-in through selectSubtitle with burnIn enabled", async () => {
    const service = await mediaService((base) => [
      { stream: movie(base) },
      { stream: burned(base) },
    ]);

    const { controller, videos } = playing(service.base);

    try {
      await eventually(() => videos.length === 1);
      controller.selectSubtitle(text.id, { burnIn: true });
      await eventually(() => videos.length === 2);
      expect(service.negotiations[1]?.burnInSubtitle).toBe(text.id);
      expect(controller.getSnapshot()).toMatchObject({
        subtitleId: text.id,
        subtitleDelivery: "burn",
      });
    } finally {
      controller.dispose();
    }
  });

  it("drops manual burn-in back to overlay when an unrevertable recovery hits capacity", async () => {
    const service = await mediaService((base) => [
      { stream: movie(base) },
      { stream: burned(base) },
      { refused: new TranscodeCapacityReached({ limit: 2 }) },
      { stream: movie(base) },
    ]);

    const { controller, videos } = playing(service.base);

    try {
      await eventually(() => videos.length === 1);
      controller.selectSubtitle(text.id);
      expect(controller.setSubtitleBurnIn(true)).toBe(true);
      await eventually(() => videos.length === 2);
      expect(controller.getSnapshot().subtitleDelivery).toBe("burn");

      // Retry is unrevertable: capacity refusal drops manual burn-in to overlay instead of turning subtitles off.
      controller.retry();
      await eventually(() => videos.length === 3);
      expect(service.negotiations[2]?.burnInSubtitle).toBe(text.id);
      expect(service.negotiations[3]?.burnInSubtitle).toBeUndefined();
      expect(controller.getSnapshot()).toMatchObject({
        subtitleId: text.id,
        subtitleDelivery: "overlay",
        subtitleBurnError: null,
      });
    } finally {
      controller.dispose();
    }
  });

  it("keeps explicit Off selection when an earlier unburn negotiation is refused", async () => {
    const service = await mediaService((base) => [
      { stream: movie(base) },
      { stream: burned(base), delayMs: 250 },
      { refused: new TranscodeCapacityReached({ limit: 2 }), delayMs: 120 },
    ]);

    const { controller, videos } = playing(service.base);

    try {
      await eventually(() => videos.length === 1);
      controller.selectSubtitle(text.id);
      expect(controller.setSubtitleBurnIn(true)).toBe(true);
      expect(controller.setSubtitleBurnIn(false)).toBe(true);
      controller.selectSubtitle(null);
      await eventually(() => service.negotiations.length === 3);
      await new Promise((resolve) => setTimeout(resolve, 180));

      expect(controller.getSnapshot()).toMatchObject({
        subtitleId: null,
        subtitleDelivery: "off",
        subtitleBurnError: null,
      });
    } finally {
      controller.dispose();
    }
  });

  it("reloads the rolled-back AirPlay native rendition when overlapping burn, subtitle, and audio requests are refused", async () => {
    const service = await mediaService((base) => [
      { stream: movie(base, [secondText]) },
      { refused: new TranscodeCapacityReached({ limit: 2 }), delayMs: 80 },
      { refused: new TranscodeCapacityReached({ limit: 2 }), delayMs: 80 },
      { refused: new TranscodeCapacityReached({ limit: 2 }) },
    ]);

    const { controller, videos } = playing(service.base);

    try {
      await eventually(() => videos.length === 1);
      videos[0]?.fireAirPlay(true);
      controller.selectSubtitle(text.id);
      await eventually(() => videos.length === 2);
      expect(videos[1]?.uri).toContain(`subtitle=${text.id}`);

      // Start burn-in, switch to secondText while burn is in flight, then supersede with a refused audio switch.
      expect(controller.setSubtitleBurnIn(true)).toBe(true);
      controller.selectSubtitle(secondText.id);
      controller.selectAudio(2);
      await eventually(() => service.negotiations.length === 4);
      await eventually(() => videos.length === 3);

      expect(controller.getSnapshot()).toMatchObject({
        subtitleId: secondText.id,
        subtitleDelivery: "native",
      });
      expect(videos[2]?.uri).toContain(`subtitle=${secondText.id}`);
    } finally {
      controller.dispose();
    }
  });

  it("preserves saved subtitle delay across an automatic AirPlay fallback when switching tracks from a burned subtitle is refused", async () => {
    const service = await mediaService((base) => [
      { stream: movie(base, [secondText]) },
      { stream: burned(base, text.id, 0, [secondText]) },
      { refused: new TranscodeCapacityReached({ limit: 2 }) },
      { refused: new TranscodeCapacityReached({ limit: 2 }) },
      { stream: movie(base, [secondText]) },
    ]);

    const { controller, videos } = playing(service.base);

    try {
      await eventually(() => videos.length === 1);
      controller.selectSubtitle(text.id);
      controller.setSubtitleDelay(1_200);
      expect(controller.getSnapshot().subtitleDelayMs).toBe(1_200);

      // Burn text locally, then connect AirPlay.
      expect(controller.setSubtitleBurnIn(true)).toBe(true);
      await eventually(() => videos.length === 2);
      videos[1]?.fireAirPlay(true);

      // Switch to secondText on AirPlay: native is refused -> automatic burn fallback -> also refused -> restores text + 1200ms delay.
      controller.selectSubtitle(secondText.id);
      await eventually(() => service.negotiations.length === 4);
      await eventually(() => controller.getSnapshot().subtitleId === text.id);
      expect(controller.getSnapshot().subtitleDelivery).toBe("burn");

      // Disconnect AirPlay and unburn: returns to local overlay with the preserved 1200 ms delay.
      videos[1]?.fireAirPlay(false);
      await eventually(() => videos.length === 3);
      expect(controller.getSnapshot()).toMatchObject({
        subtitleId: text.id,
        subtitleDelivery: "overlay",
        subtitleDelayMs: 1_200,
      });
    } finally {
      controller.dispose();
    }
  });

  it("does not emit an unburn error when rapid burn off then on is refused while the burned stream is still loaded", async () => {
    const service = await mediaService((base) => [
      { stream: movie(base) },
      { stream: burned(base) },
      { stream: movie(base), delayMs: 200 },
      { refused: new TranscodeCapacityReached({ limit: 2 }) },
    ]);

    const { controller, videos } = playing(service.base);

    try {
      await eventually(() => videos.length === 1);
      controller.selectSubtitle(text.id);
      expect(controller.setSubtitleBurnIn(true)).toBe(true);
      await eventually(() => videos.length === 2);

      expect(controller.setSubtitleBurnIn(false)).toBe(true);
      expect(controller.setSubtitleBurnIn(true)).toBe(true);
      await eventually(() => service.negotiations.length === 4);
      await new Promise((resolve) => setTimeout(resolve, 60));

      expect(controller.getSnapshot()).toMatchObject({
        subtitleId: text.id,
        subtitleDelivery: "burn",
        subtitleBurnError: null,
      });
    } finally {
      controller.dispose();
    }
  });

  it("strips native AirPlay subtitles from AVPlayer when rollback lands on Off or local overlay", async () => {
    const service = await mediaService((base) => [
      { stream: movie(base) },
      { refused: new TranscodeCapacityReached({ limit: 2 }), delayMs: 80 },
      { refused: new TranscodeCapacityReached({ limit: 2 }) },
      { refused: new TranscodeCapacityReached({ limit: 2 }), delayMs: 80 },
      { refused: new TranscodeCapacityReached({ limit: 2 }) },
    ]);

    const { controller, videos } = playing(service.base);

    try {
      await eventually(() => videos.length === 1);
      videos[0]?.fireAirPlay(true);
      controller.selectSubtitle(text.id);
      await eventually(() => videos.length === 2);
      expect(videos[1]?.uri).toContain(`subtitle=${text.id}`);

      // Trigger burn-in then select Off while pending; both refused -> AVPlayer reloads without subtitle=.
      expect(controller.setSubtitleBurnIn(true)).toBe(true);
      controller.selectSubtitle(null);
      await eventually(() => service.negotiations.length === 3);
      await eventually(() => videos.length === 3);
      expect(controller.getSnapshot()).toMatchObject({
        subtitleId: null,
        subtitleDelivery: "off",
      });
      expect(videos[2]?.uri).not.toContain("subtitle=");

      // Re-enable AirPlay native subtitles, trigger burn-in, then disconnect AirPlay before refusal.
      controller.selectSubtitle(text.id);
      await eventually(() => videos.length === 4);
      expect(videos[3]?.uri).toContain(`subtitle=${text.id}`);

      expect(controller.setSubtitleBurnIn(true)).toBe(true);
      videos[3]?.fireAirPlay(false);
      await eventually(() => service.negotiations.length === 5);
      await eventually(() => videos.length === 5);
      expect(controller.getSnapshot()).toMatchObject({
        subtitleId: text.id,
        subtitleDelivery: "overlay",
      });
      expect(videos[4]?.uri).not.toContain("subtitle=");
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

const viewerActionsOf = (batches: ReadonlyArray<ClientDiagnosticsRequest>) =>
  batches.flatMap((batch) =>
    batch.events.flatMap(({ observation }) =>
      Predicate.isTagged(observation, "ViewerActed") ? [observation] : [],
    ),
  );

describe("PlayerController viewer action diagnostics", () => {
  it("records one action per viewer choice and none for initial setup, restores, or recoveries", async () => {
    let refused = false;

    const audioTracks = [
      {
        index: 1,
        codec: "aac",
        profile: null,
        channels: 2,
        channelLayout: "stereo",
        language: "eng",
        title: "English",
        default: true,
        bitRate: null,
      },
      {
        index: 2,
        codec: "eac3",
        profile: null,
        channels: 6,
        channelLayout: "5.1",
        language: "jpn",
        title: "Japanese",
        default: false,
        bitRate: null,
      },
    ];

    const subtitles = [
      {
        id: "e3",
        source: "embedded" as const,
        codec: "subrip",
        kind: "text" as const,
        language: "eng",
        forced: false,
        default: false,
        hearingImpaired: false,
        url: "http://127.0.0.1/sub-e3.vtt",
      },
      {
        id: "x123456789abc",
        source: "sidecar" as const,
        codec: "vtt",
        kind: "text" as const,
        language: "spa",
        forced: false,
        default: false,
        hearingImpaired: false,
        url: "http://127.0.0.1/sub-x.vtt",
      },
    ];

    const service = await mediaService((base) =>
      Array.from({ length: 12 }, (_, index) => ({
        stream: {
          ...copy(base, `s${String(index)}`),
          audio: {
            streamIndex: index < 2 ? 1 : 2,
            codec: index < 2 ? "aac" : "eac3",
            channels: index < 2 ? 2 : 6,
          },
          subtitles,
        },
      })),
    );

    const batches: Array<ClientDiagnosticsRequest> = [];
    const videos: Array<TestVideo> = [];

    const controller = new PlayerController({
      createVideo: (source) => {
        const video = new TestVideo(source);

        videos.push(video);

        return video;
      },
      services: {
        report: () => Promise.resolve({ applied: true, watched: false }),
        sendDiagnostics: (request) => {
          batches.push(request);

          return Promise.resolve();
        },
      },
      onNewSession: () => undefined,
      session: () => refused,
      refusesPlay: () => refused,
      quality: "720p",
      rate: 1.5,
      intentAt: null,
      play: true,
      background: false,
      hdrScreen: false,
    });

    const startWithAudio: CoreStart = {
      ...coreStart,
      file: {
        ...coreStart.file,
        probe: { ...coreStart.file.probe, audio: audioTracks },
      },
    };

    controller.start(
      PlaySource.Streamed({
        play: Result.getOrThrow(startedPlay(startWithAudio, service.base)),
        atMs: 60_000,
        audioStreamIndex: 1,
      }),
    );

    await eventually(() => videos.length === 1);
    videos[0]?.fireStatus("readyToPlay");
    controller.showedFrame();

    // Restoring preferred subtitles at startup must not record a viewer action.
    controller.selectSubtitle("e3", { record: false });
    // Repeating an already-active choice must not record a viewer action.
    controller.selectQuality("720p");
    controller.selectAudio(1);
    controller.setRate(1.5);
    // A group session played at normal speed, so the same choice applies again.
    controller.port.setPlaybackRate(1);
    controller.setRate(1.5);
    expect(videos[0]?.playbackRate).toBe(1.5);
    // Losing the track in use must not record a viewer action.
    controller.updateSubtitle({ fileId: coreStart.file.id, remove: "e3" });
    expect(controller.getSnapshot().subtitleId).toBeNull();

    // Viewer actions:
    controller.selectQuality("480p");
    await eventually(() => videos.length === 2);
    videos[1]?.fireStatus("readyToPlay");

    controller.selectAudio(2);
    await eventually(() => videos.length === 3);
    videos[2]?.fireStatus("readyToPlay");

    controller.selectSubtitle("x123456789abc");
    controller.setSubtitleDelay(500);
    expect(controller.setSubtitleBurnIn(true)).toBe(true);
    await eventually(() => videos.length === 4);
    videos[3]?.fireStatus("readyToPlay");

    controller.selectSubtitle(null);
    await eventually(() => videos.length === 5);
    videos[4]?.fireStatus("readyToPlay");

    controller.setRate(2);

    // Buffer holds 120s so the seek stays on the current video.
    if (videos[4] !== undefined) videos[4].bufferedPosition = 300;
    controller.seek(120_000);
    // Pressed outside the app, as in Control Center or on the TV remote.
    videos[4]?.pressPause();
    videos[4]?.pressPlay();
    // A group session where only the host controls: the pause leaves it, the play is undone.
    refused = true;
    videos[4]?.pressPause();
    videos[4]?.pressPlay();
    refused = false;

    // Try Lower Quality records LowerQuality once, not Retry too.
    controller.tryLowerQuality();
    await eventually(() => videos.length === 6);
    videos[5]?.fireStatus("readyToPlay");

    controller.retry();
    await eventually(() => videos.length === 7);
    videos[6]?.fireStatus("readyToPlay");

    // App background park must not record a viewer pause. What was done goes out by then.
    controller.appStateChanged("background");
    await eventually(() =>
      viewerActionsOf(batches).some(({ action }) => Predicate.isTagged(action, "Retry")),
    );

    controller.dispose();

    expect(viewerActionsOf(batches).map((obs) => obs.action)).toStrictEqual([
      ViewerAction.cases.Quality.make({ choice: "480p" }),
      ViewerAction.cases.AudioTrack.make({ streamIndex: 2, language: "jpn" }),
      ViewerAction.cases.Subtitles.make({ track: { source: "sidecar", language: "spa" } }),
      ViewerAction.cases.SubtitleDelay.make({ delayMs: 500 }),
      ViewerAction.cases.SubtitleBurnIn.make({ on: true }),
      ViewerAction.cases.Subtitles.make({ track: null }),
      ViewerAction.cases.Speed.make({ rate: 2 }),
      ViewerAction.cases.Seek.make({ toSeconds: 120 }),
      ViewerAction.cases.Pause.make({ by: "viewer" }),
      ViewerAction.cases.Play.make({}),
      ViewerAction.cases.Pause.make({ by: "viewer" }),
      ViewerAction.cases.LowerQuality.make({}),
      ViewerAction.cases.Retry.make({}),
    ]);
  });
});
