import { createServer } from "node:http";
import type { IncomingMessage, Server } from "node:http";

import { CAST_ROUTES } from "@lar-media/contracts/cast";
import type { ClientCapabilities } from "@lar-media/contracts/media-playback";
import {
  FileResolverUnavailable,
  MEDIA_ROUTES,
  NegotiateResponse,
  PlaybackTokenInvalid,
  TranscodeCapacityReached,
  UnsupportedPlayback,
} from "@lar-media/contracts/media-playback";
import { Brand, Result, Schema } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { TimeRangesLike } from "@/playback/media-element-player";
import type { CoreStart } from "@/playback/play-session";
import { PlaybackController, StartChoice } from "@/playback/playback-controller";
import type { PlaybackElement } from "@/playback/playback-controller";
import type { AttachedStream, StreamAttacher } from "@/playback/stream-attachment";

import type {
  CastLoadRequest,
  CastSession,
  RemotePlayer,
  RemotePlayerChange,
  RemotePlayerController,
} from "./cast-api";
import { CastPlayback } from "./cast-playback";
import type { CastSdk } from "./cast-sdk";

const CREDENTIAL = `r1.${"c".repeat(43)}`;

const NOTHING_BUFFERED: TimeRangesLike = { length: 0, start: () => 0, end: () => 0 };

class TestElement extends EventTarget implements PlaybackElement {
  currentTime = 0;
  playbackRate = 1;
  paused = true;
  ended = false;
  seeking = false;
  readyState = 4;
  buffered = NOTHING_BUFFERED;
  readonly textTracks = Object.assign(new EventTarget(), {
    *[Symbol.iterator]() {
      yield* [];
    },
  });
  readonly ownerDocument = { defaultView: new EventTarget() };

  play(): Promise<void> {
    this.paused = false;
    this.dispatchEvent(new Event("playing"));

    return Promise.resolve();
  }

  pause(): void {
    this.paused = true;
    this.dispatchEvent(new Event("pause"));
  }
}

const recordingAttacher = (): StreamAttacher & { readonly urls: Array<string> } => {
  const urls: Array<string> = [];

  return {
    urls,
    preload: () => undefined,
    attach: (stream) => {
      urls.push(stream.url);

      return Promise.resolve<AttachedStream>({
        engine: "hls.js",
        reloadPlaylist: () => Promise.resolve(),
        waitingOnService: () => false,
        detach: () => undefined,
      });
    },
  };
};

const titleId = Brand.nominal<CoreStart["titleId"]>()("cast-title");

const fileId = Brand.nominal<CoreStart["file"]["id"]>()("cast-file");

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
  playbackId: "4d1c2a52-0b5e-4f7e-9d6c-8b2f1e3a7c91",
  startedAt: 1_762_000_000_000,
  ticket: "t1.cast-ticket",
  expiresAt: 4_102_444_800_000,
};

const capabilities: ClientCapabilities = {
  containers: ["mp4"],
  videoCodecs: [{ codec: "h264" }],
  audioCodecs: [{ codec: "aac", maxChannels: 2 }],
  maxWidth: 1920,
  maxHeight: 1080,
  hls: false,
  mse: true,
};

const NegotiateBody = Schema.Struct({
  startSeconds: Schema.Finite,
  audioStreamIndex: Schema.optional(Schema.Int),
  burnInSubtitle: Schema.optional(Schema.String),
  quality: Schema.optional(
    Schema.Struct({
      maxHeight: Schema.optional(Schema.Int),
      maxBitrate: Schema.optional(Schema.Int),
    }),
  ),
});

const decodeNegotiation = Schema.decodeUnknownSync(Schema.fromJsonString(NegotiateBody));

const encodeStream = Schema.encodeSync(Schema.toCodecJson(NegotiateResponse));

const decodeStream = Schema.decodeUnknownSync(NegotiateResponse);

const decodeAddress = Schema.decodeUnknownSync(Schema.Struct({ port: Schema.Int }));

const idOf = (name: string): string => name.padEnd(22, "0");

const streamFor = (base: string, name: string, burnedInSubtitle?: string) =>
  decodeStream({
    mode: "transcode-qsv",
    url: `${base}/media/hls/${idOf(name)}/1/index.m3u8?ticket=t1.cast-ticket`,
    streamId: idOf(name),
    generation: 1,
    startSeconds: 0,
    durationSeconds: 1500,
    video: { codec: "h264", width: 1920, height: 1080, dynamicRange: "sdr" },
    audio: { streamIndex: 1, codec: "aac", channels: 2 },
    transcode: { stages: [], changes: [] },
    burnedInSubtitle,
    subtitles: [
      {
        id: "e5",
        source: "embedded",
        codec: "subrip",
        kind: "text",
        language: "eng",
        forced: false,
        default: false,
        hearingImpaired: false,
        url: `${base}/media/subtitles/f1/e5.vtt?ticket=t1.cast-ticket`,
      },
    ],
    expiresAt: 4_102_444_800_000,
  });

const bodyOf = (request: IncomingMessage): Promise<string> =>
  new Promise((resolve, reject) => {
    const chunks: Array<Buffer> = [];

    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });

const servers: Array<Server> = [];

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

type CastAnswer =
  | NegotiateResponse
  | { readonly stream: NegotiateResponse; readonly delayMs?: number }
  | { readonly refused: TranscodeCapacityReached; readonly delayMs?: number }
  | { readonly unsupported: UnsupportedPlayback; readonly delayMs?: number }
  | { readonly unavailable: FileResolverUnavailable; readonly delayMs?: number }
  | { readonly expired: PlaybackTokenInvalid; readonly delayMs?: number };

const encodeRefused = Schema.encodeSync(Schema.toCodecJson(TranscodeCapacityReached));

const encodeUnsupported = Schema.encodeSync(Schema.toCodecJson(UnsupportedPlayback));

const encodeUnavailable = Schema.encodeSync(Schema.toCodecJson(FileResolverUnavailable));

const encodeExpired = Schema.encodeSync(Schema.toCodecJson(PlaybackTokenInvalid));

const castMediaService = async (answers: (base: string) => ReadonlyArray<CastAnswer>) => {
  const negotiations: Array<typeof NegotiateBody.Type> = [];
  let script: ReadonlyArray<CastAnswer> = [];

  const server = createServer((request, response) => {
    void bodyOf(request).then(async (body) => {
      if (request.url === MEDIA_ROUTES.negotiate) {
        const answer = script[negotiations.length];

        negotiations.push(decodeNegotiation(body));

        if (answer === undefined) {
          response.writeHead(500, { "content-type": "application/json" });
          response.end('{"message":"no more streams"}');

          return undefined;
        }

        if ("delayMs" in answer) {
          await new Promise((resolve) => setTimeout(resolve, answer.delayMs));
        }

        if ("refused" in answer) {
          response.writeHead(503, { "content-type": "application/json" });
          response.end(JSON.stringify(encodeRefused(answer.refused)));

          return undefined;
        }

        if ("unsupported" in answer) {
          response.writeHead(422, { "content-type": "application/json" });
          response.end(JSON.stringify(encodeUnsupported(answer.unsupported)));

          return undefined;
        }

        if ("unavailable" in answer) {
          response.writeHead(503, { "content-type": "application/json" });
          response.end(JSON.stringify(encodeUnavailable(answer.unavailable)));

          return undefined;
        }

        if ("expired" in answer) {
          response.writeHead(401, { "content-type": "application/json" });
          response.end(JSON.stringify(encodeExpired(answer.expired)));

          return undefined;
        }

        const stream = "stream" in answer ? answer.stream : answer;

        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(encodeStream(stream)));

        return undefined;
      }

      if (request.url === CAST_ROUTES.receiver) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ credential: CREDENTIAL }));

        return undefined;
      }

      response.writeHead(200, { "content-type": "application/json" });
      response.end("null");

      return undefined;
    });
  });

  servers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const base = `http://127.0.0.1:${String(decodeAddress(server.address()).port)}`;

  script = answers(base);

  return { base, negotiations };
};

interface RecordedLoad {
  readonly contentUrl: string;
  readonly trackIds: ReadonlyArray<string>;
  readonly activeTrackIds: ReadonlyArray<number>;
}

const fakeCastEnvironment = () => {
  const loads: Array<RecordedLoad> = [];
  const handlers = new Set<(event: RemotePlayerChange) => void>();
  let currentContentUrl: string | null = null;

  class FakeTrack {
    readonly trackId: number;
    readonly trackType: string;
    trackContentId = "";
    trackContentType = "";
    subtype = "";
    name = "";
    language = "";

    constructor(trackId: number, trackType: string) {
      this.trackId = trackId;
      this.trackType = trackType;
    }
  }

  type SdkMediaInfo = InstanceType<CastSdk["cast"]["media"]["MediaInfo"]>;

  class FakeMediaInfo {
    contentUrl: string;
    streamType = "BUFFERED";
    duration = 0;
    metadata: SdkMediaInfo["metadata"] = { title: "", images: [] };
    tracks: Array<FakeTrack> = [];
    hlsSegmentFormat?: string;
    hlsVideoSegmentFormat?: string;

    constructor(contentId: string, _contentType: string) {
      this.contentUrl = contentId;
    }
  }

  class FakeLoadRequest implements CastLoadRequest {
    readonly mediaInfo: SdkMediaInfo;
    autoplay = true;
    currentTime = 0;
    activeTrackIds: Array<number> = [];

    constructor(mediaInfo: SdkMediaInfo) {
      this.mediaInfo = mediaInfo;
    }
  }

  class FakeRemotePlayer implements RemotePlayer {
    readonly isConnected = true;
    get mediaInfo() {
      return currentContentUrl === null ? null : { contentId: currentContentUrl };
    }
    readonly isPaused = false;
    readonly isMuted = false;
    readonly canControlVolume = true;
    readonly duration = 1500;
    readonly playerState = "PLAYING";
    currentTime = 30;
    volumeLevel = 1;
  }

  class FakeRemoteController implements RemotePlayerController {
    playOrPause(): void {}
    seek(): void {}
    stop(): void {}
    muteOrUnmute(): void {}
    setVolumeLevel(): void {}
    addEventListener(_type: string, handler: (event: RemotePlayerChange) => void): void {
      handlers.add(handler);
    }
    removeEventListener(_type: string, handler: (event: RemotePlayerChange) => void): void {
      handlers.delete(handler);
    }
  }

  const sdk: CastSdk = {
    framework: {
      CastContext: {
        getInstance: () => {
          throw new Error("not used");
        },
      },
      CastContextEventType: { CAST_STATE_CHANGED: "cast", SESSION_STATE_CHANGED: "session" },
      RemotePlayer: FakeRemotePlayer,
      RemotePlayerController: FakeRemoteController,
      RemotePlayerEventType: { ANY_CHANGE: "anyChanged" },
    },
    cast: {
      AutoJoinPolicy: { TAB_AND_ORIGIN_SCOPED: "tab_and_origin_scoped" },
      Image: class {
        readonly url: string;
        constructor(url: string) {
          this.url = url;
        }
      },
      media: {
        DEFAULT_MEDIA_RECEIVER_APP_ID: "CC1AD845",
        MediaInfo: FakeMediaInfo,
        MovieMediaMetadata: class {
          title = "";
          images = [];
        },
        TvShowMediaMetadata: class {
          title = "";
          images = [];
        },
        Track: FakeTrack,
        LoadRequest: FakeLoadRequest,
        EditTracksInfoRequest: class {
          readonly activeTrackIds: ReadonlyArray<number>;
          constructor(activeTrackIds: Array<number>) {
            this.activeTrackIds = activeTrackIds;
          }
        },
      },
    },
  };

  const session: CastSession = {
    getCastDevice: () => ({ friendlyName: "Living Room TV" }),
    loadMedia: (request) => {
      if (!(request instanceof FakeLoadRequest)) {
        throw new Error("Expected FakeLoadRequest");
      }

      currentContentUrl = request.mediaInfo.contentUrl;
      loads.push({
        contentUrl: request.mediaInfo.contentUrl,
        trackIds: request.mediaInfo.tracks.map((track) => track.trackContentId),
        activeTrackIds: [...request.activeTrackIds],
      });

      for (const handler of handlers) {
        handler({ field: "mediaInfo", value: { contentId: currentContentUrl } });
      }

      return Promise.resolve(undefined);
    },
    getMediaSession: () => null,
  };

  return { sdk, session, loads };
};

const settles = async (check: () => boolean, tries = 200): Promise<void> => {
  if (check() || tries === 0) {
    expect(check()).toBe(true);

    return;
  }

  await new Promise((resolve) => setTimeout(resolve, 10));

  return settles(check, tries - 1);
};

describe("CastPlayback manual subtitle burn-in", () => {
  it("reloads the Chromecast receiver with and without burnInSubtitle when toggled during casting", async () => {
    const service = await castMediaService((base) => [
      streamFor(base, "local"),
      streamFor(base, "cast-vtt"),
      streamFor(base, "cast-burn", "e5"),
      streamFor(base, "cast-unburn"),
    ]);

    const element = new TestElement();
    const streams = recordingAttacher();

    const controller = new PlaybackController(
      {
        play: {
          start: () => Promise.resolve(coreStart),
          report: () => Promise.resolve({ applied: true, watched: false }),
        },
        mediaBaseUrl: service.base,
        sendDiagnostics: () => Promise.resolve(),
      },
      element,
      capabilities,
      streams,
      {
        titleId,
        episodeId: null,
        fileId: null,
        start: StartChoice.Beginning(),
        quality: "1080p",
        session: () => false,
      },
    );

    await controller.start();
    await settles(() => streams.urls.length === 1);
    controller.selectSubtitle("e5");

    const { sdk, session, loads } = fakeCastEnvironment();
    const sessionEnd = new AbortController();

    const started = await CastPlayback.start(
      sdk,
      session,
      controller,
      { title: "Harbour Lights", episode: null, imageUrl: null },
      () => undefined,
      () => undefined,
      sessionEnd.signal,
    );

    if (Result.isFailure(started)) {
      throw new Error(`Expected cast start to succeed, got ${started.failure}`);
    }

    const cast = started.success;

    expect(loads).toHaveLength(1);
    expect(service.negotiations[1]?.burnInSubtitle).toBeUndefined();
    expect(loads[0]?.trackIds).toHaveLength(1);
    expect(loads[0]?.activeTrackIds).toEqual([1]);

    // Turn manual burn-in ON while casting: receiver reloads with burnInSubtitle and no WebVTT track.
    expect(controller.setSubtitleBurnIn(true)).toBe(true);
    await settles(() => loads.length === 2);

    expect(streams.urls).toHaveLength(1);
    expect(service.negotiations[2]?.burnInSubtitle).toBe("e5");
    expect(loads[1]?.trackIds).toEqual([]);
    expect(loads[1]?.activeTrackIds).toEqual([]);
    expect(controller.getSnapshot().subtitleBurnIn).toBe(true);
    expect(controller.getSnapshot().playing?.burnedInSubtitle).toBe("e5");

    // Turn manual burn-in OFF while casting: receiver reloads without burnInSubtitle and restores WebVTT track.
    expect(controller.setSubtitleBurnIn(false)).toBe(true);
    await settles(() => loads.length === 3);

    expect(streams.urls).toHaveLength(1);
    expect(service.negotiations[3]?.burnInSubtitle).toBeUndefined();
    expect(loads[2]?.trackIds).toHaveLength(1);
    expect(loads[2]?.activeTrackIds).toEqual([1]);
    expect(controller.getSnapshot().subtitleBurnIn).toBe(false);
    expect(controller.getSnapshot().playing?.burnedInSubtitle).toBeUndefined();

    cast.stop(false);
    sessionEnd.abort();
    controller.dispose();
  });

  it("keeps the cast alive, reverts burn-in, and reports subtitleBurnError when burn or unburn is refused", async () => {
    const service = await castMediaService((base) => [
      streamFor(base, "local"),
      streamFor(base, "cast-vtt"),
      { unsupported: new UnsupportedPlayback({ reason: "no-transcode-target" }) },
      { refused: new TranscodeCapacityReached({ limit: 2 }) },
      streamFor(base, "cast-burn", "e5"),
      { refused: new TranscodeCapacityReached({ limit: 2 }) },
    ]);

    const element = new TestElement();
    const streams = recordingAttacher();

    const controller = new PlaybackController(
      {
        play: {
          start: () => Promise.resolve(coreStart),
          report: () => Promise.resolve({ applied: true, watched: false }),
        },
        mediaBaseUrl: service.base,
        sendDiagnostics: () => Promise.resolve(),
      },
      element,
      capabilities,
      streams,
      {
        titleId,
        episodeId: null,
        fileId: null,
        start: StartChoice.Beginning(),
        quality: "1080p",
        session: () => false,
      },
    );

    await controller.start();
    await settles(() => streams.urls.length === 1);
    controller.selectSubtitle("e5");

    const { sdk, session, loads } = fakeCastEnvironment();
    const lost: Array<string> = [];
    const sessionEnd = new AbortController();

    const started = await CastPlayback.start(
      sdk,
      session,
      controller,
      { title: "Harbour Lights", episode: null, imageUrl: null },
      (message) => {
        lost.push(message);
      },
      () => undefined,
      sessionEnd.signal,
    );

    if (Result.isFailure(started)) {
      throw new Error(`Expected cast start to succeed, got ${started.failure}`);
    }

    const cast = started.success;

    // UnsupportedPlayback refusal on manual burn-in keeps the cast alive and reverts the toggle.
    expect(controller.setSubtitleBurnIn(true)).toBe(true);
    await settles(() => controller.getSnapshot().subtitleBurnError !== null);

    expect(lost).toStrictEqual([]);
    expect(loads).toHaveLength(1);
    expect(controller.getSnapshot()).toMatchObject({
      subtitleId: "e5",
      subtitleBurnIn: false,
      subtitleBurnError: "Couldn’t burn subtitles into the video",
    });

    // TranscodeCapacityReached refusal on manual burn-in also reverts cleanly without dropping the cast.
    expect(controller.setSubtitleBurnIn(true)).toBe(true);
    await settles(() => controller.getSnapshot().subtitleBurnError !== null);

    expect(lost).toStrictEqual([]);
    expect(loads).toHaveLength(1);
    expect(controller.getSnapshot().subtitleBurnIn).toBe(false);

    // Succeed in burning on TV, then refuse unburn: keeps burned stream and reports error.
    expect(controller.setSubtitleBurnIn(true)).toBe(true);
    await settles(() => loads.length === 2);
    expect(controller.getSnapshot().subtitleBurnIn).toBe(true);
    expect(controller.getSnapshot().subtitleBurnError).toBeNull();

    expect(controller.setSubtitleBurnIn(false)).toBe(true);
    await settles(() => controller.getSnapshot().subtitleBurnError !== null);

    expect(lost).toStrictEqual([]);
    expect(loads).toHaveLength(2);
    expect(controller.getSnapshot()).toMatchObject({
      subtitleId: "e5",
      subtitleBurnIn: true,
      subtitleBurnError: "Couldn’t switch back to player subtitles",
    });

    cast.stop(false);
    sessionEnd.abort();
    controller.dispose();
  });

  it("preserves refusal rollback across a transient retry without ending the cast", async () => {
    const service = await castMediaService((base) => [
      streamFor(base, "local"),
      streamFor(base, "cast-vtt"),
      { unavailable: new FileResolverUnavailable({ cause: "try again" }) },
      { unsupported: new UnsupportedPlayback({ reason: "no-transcode-target" }) },
    ]);

    const element = new TestElement();
    const streams = recordingAttacher();

    const controller = new PlaybackController(
      {
        play: {
          start: () => Promise.resolve(coreStart),
          report: () => Promise.resolve({ applied: true, watched: false }),
        },
        mediaBaseUrl: service.base,
        sendDiagnostics: () => Promise.resolve(),
      },
      element,
      capabilities,
      streams,
      {
        titleId,
        episodeId: null,
        fileId: null,
        start: StartChoice.Beginning(),
        quality: "1080p",
        session: () => false,
      },
    );

    await controller.start();
    await settles(() => streams.urls.length === 1);
    controller.selectSubtitle("e5");

    const { sdk, session, loads } = fakeCastEnvironment();
    const lost: Array<string> = [];
    const sessionEnd = new AbortController();

    const started = await CastPlayback.start(
      sdk,
      session,
      controller,
      { title: "Harbour Lights", episode: null, imageUrl: null },
      (message) => {
        lost.push(message);
      },
      () => undefined,
      sessionEnd.signal,
    );

    if (Result.isFailure(started)) {
      throw new Error(`Expected cast start to succeed, got ${started.failure}`);
    }

    const cast = started.success;

    vi.useFakeTimers({ shouldAdvanceTime: true });

    try {
      expect(controller.setSubtitleBurnIn(true)).toBe(true);
      await settles(() => service.negotiations.length === 3);

      await vi.advanceTimersByTimeAsync(30_000);
      await settles(() => controller.getSnapshot().subtitleBurnError !== null);

      expect(lost).toStrictEqual([]);
      expect(loads).toHaveLength(1);
      expect(controller.getSnapshot()).toMatchObject({
        subtitleId: "e5",
        subtitleBurnIn: false,
        subtitleBurnError: "Couldn’t burn subtitles into the video",
      });
    } finally {
      vi.useRealTimers();
      cast.stop(false);
      sessionEnd.abort();
      controller.dispose();
    }
  });

  it("keeps a queued 720p choice when an earlier burn-in reload is refused and retains queued unburn errors across receiver acks", async () => {
    const service = await castMediaService((base) => [
      streamFor(base, "local"),
      streamFor(base, "cast-1080"),
      { refused: new TranscodeCapacityReached({ limit: 2 }), delayMs: 80 },
      streamFor(base, "cast-720"),
      streamFor(base, "cast-burn", "e5"),
      { refused: new TranscodeCapacityReached({ limit: 2 }) },
    ]);

    const element = new TestElement();
    const streams = recordingAttacher();

    const controller = new PlaybackController(
      {
        play: {
          start: () => Promise.resolve(coreStart),
          report: () => Promise.resolve({ applied: true, watched: false }),
        },
        mediaBaseUrl: service.base,
        sendDiagnostics: () => Promise.resolve(),
      },
      element,
      capabilities,
      streams,
      {
        titleId,
        episodeId: null,
        fileId: null,
        start: StartChoice.Beginning(),
        quality: "1080p",
        session: () => false,
      },
    );

    await controller.start();
    await settles(() => streams.urls.length === 1);
    controller.selectSubtitle("e5");

    const { sdk, session, loads } = fakeCastEnvironment();
    const pendingBurnLoads: Array<() => void> = [];
    const baseLoadMedia = session.loadMedia.bind(session);

    session.loadMedia = (request) => {
      if (loads.length === 2) {
        return new Promise<string | undefined>((resolve) => {
          pendingBurnLoads.push(() => {
            void baseLoadMedia(request).then(resolve);
          });
        });
      }

      return baseLoadMedia(request);
    };

    const lost: Array<string> = [];
    const sessionEnd = new AbortController();

    const started = await CastPlayback.start(
      sdk,
      session,
      controller,
      { title: "Harbour Lights", episode: null, imageUrl: null },
      (message) => {
        lost.push(message);
      },
      () => undefined,
      sessionEnd.signal,
    );

    if (Result.isFailure(started)) {
      throw new Error(`Expected cast start to succeed, got ${started.failure}`);
    }

    const cast = started.success;

    // Burn ON is refused while 720p is queued: burn reverts, but 720p still loads on the receiver.
    expect(controller.setSubtitleBurnIn(true)).toBe(true);
    await settles(() => service.negotiations.length === 3);
    controller.selectQuality("720p");
    await settles(() => loads.length === 2);

    expect(lost).toStrictEqual([]);
    expect(controller.getSnapshot()).toMatchObject({
      quality: "720p",
      subtitleId: "e5",
      subtitleBurnIn: false,
    });
    expect(service.negotiations[3]?.burnInSubtitle).toBeUndefined();
    expect(service.negotiations[3]?.quality?.maxHeight).toBe(720);

    // Burn ON starts loading on TV; queue Unburn before loadMedia acks, then let ack finish and refuse Unburn.
    expect(controller.setSubtitleBurnIn(true)).toBe(true);
    await settles(() => pendingBurnLoads.length === 1);
    expect(controller.setSubtitleBurnIn(false)).toBe(true);

    pendingBurnLoads.shift()?.();
    await settles(() => controller.getSnapshot().subtitleBurnError !== null);

    expect(lost).toStrictEqual([]);
    expect(controller.getSnapshot()).toMatchObject({
      subtitleId: "e5",
      subtitleBurnIn: true,
      subtitleBurnError: "Couldn’t switch back to player subtitles",
    });

    cast.stop(false);
    sessionEnd.abort();
    controller.dispose();
  });

  it("retains pending retry burn error across a mid-retry quality change and clears receiver tracks on Off refusal", async () => {
    const service = await castMediaService((base) => [
      streamFor(base, "local"),
      streamFor(base, "cast-vtt"),
      { unavailable: new FileResolverUnavailable({ cause: "try again" }) },
      { refused: new TranscodeCapacityReached({ limit: 2 }) },
      { refused: new TranscodeCapacityReached({ limit: 2 }), delayMs: 80 },
      { refused: new TranscodeCapacityReached({ limit: 2 }) },
    ]);

    const element = new TestElement();
    const streams = recordingAttacher();

    const controller = new PlaybackController(
      {
        play: {
          start: () => Promise.resolve(coreStart),
          report: () => Promise.resolve({ applied: true, watched: false }),
        },
        mediaBaseUrl: service.base,
        sendDiagnostics: () => Promise.resolve(),
      },
      element,
      capabilities,
      streams,
      {
        titleId,
        episodeId: null,
        fileId: null,
        start: StartChoice.Beginning(),
        quality: "1080p",
        session: () => false,
      },
    );

    await controller.start();
    await settles(() => streams.urls.length === 1);
    controller.selectSubtitle("e5");

    const { sdk, session } = fakeCastEnvironment();
    const trackEdits: Array<ReadonlyArray<number>> = [];

    session.getMediaSession = () => ({
      idleReason: null,
      editTracksInfo: (request, onSuccess) => {
        trackEdits.push([...request.activeTrackIds]);
        onSuccess();
      },
    });

    const lost: Array<string> = [];
    const sessionEnd = new AbortController();

    const started = await CastPlayback.start(
      sdk,
      session,
      controller,
      { title: "Harbour Lights", episode: null, imageUrl: null },
      (message) => {
        lost.push(message);
      },
      () => undefined,
      sessionEnd.signal,
    );

    if (Result.isFailure(started)) {
      throw new Error(`Expected cast start to succeed, got ${started.failure}`);
    }

    const cast = started.success;

    // Burn ON hits transient error and schedules retry; changing quality during retry keeps the burn error when refused.
    expect(controller.setSubtitleBurnIn(true)).toBe(true);
    await settles(() => service.negotiations.length === 3);

    controller.selectQuality("720p");
    await settles(() => controller.getSnapshot().subtitleBurnError !== null);

    expect(lost).toStrictEqual([]);
    expect(controller.getSnapshot()).toMatchObject({
      quality: "1080p",
      subtitleId: "e5",
      subtitleBurnIn: false,
      subtitleBurnError: "Couldn’t burn subtitles into the video",
    });

    // Burn ON then select Off while pending; both refused -> receiver clears active track [1] to [].
    expect(controller.setSubtitleBurnIn(true)).toBe(true);
    await settles(() => service.negotiations.length === 5);
    controller.selectSubtitle(null);
    await settles(() => trackEdits.length > 0);

    expect(lost).toStrictEqual([]);
    expect(controller.getSnapshot()).toMatchObject({
      subtitleId: null,
      subtitleBurnIn: false,
      subtitleBurnError: null,
    });
    expect(trackEdits.at(-1)).toStrictEqual([]);

    cast.stop(false);
    sessionEnd.abort();
    controller.dispose();
  });

  it("preserves burn-in rollback across a failed seek during retry and reconciles Off selected while loadMedia is in flight", async () => {
    const service = await castMediaService((base) => [
      streamFor(base, "local"),
      streamFor(base, "cast-vtt"),
      { unavailable: new FileResolverUnavailable({ cause: "try again" }) },
      { unavailable: new FileResolverUnavailable({ cause: "still busy" }), delayMs: 2_000 },
      { unsupported: new UnsupportedPlayback({ reason: "no-transcode-target" }) },
      { unsupported: new UnsupportedPlayback({ reason: "no-transcode-target" }) },
      streamFor(base, "cast-burn", "e5"),
      streamFor(base, "cast-unburn"),
    ]);

    const element = new TestElement();
    const streams = recordingAttacher();

    const controller = new PlaybackController(
      {
        play: {
          start: () => Promise.resolve(coreStart),
          report: () => Promise.resolve({ applied: true, watched: false }),
        },
        mediaBaseUrl: service.base,
        sendDiagnostics: () => Promise.resolve(),
      },
      element,
      capabilities,
      streams,
      {
        titleId,
        episodeId: null,
        fileId: null,
        start: StartChoice.Beginning(),
        quality: "1080p",
        session: () => false,
      },
    );

    await controller.start();
    await settles(() => streams.urls.length === 1);
    controller.selectSubtitle("e5");

    const { sdk, session, loads } = fakeCastEnvironment();
    const trackEdits: Array<ReadonlyArray<number>> = [];
    let mediaAvailable = true;

    session.getMediaSession = () =>
      mediaAvailable
        ? {
            idleReason: null,
            editTracksInfo: (request, onSuccess) => {
              trackEdits.push([...request.activeTrackIds]);
              onSuccess();
            },
          }
        : null;

    const pendingUnburnLoads: Array<() => void> = [];
    const baseLoadMedia = session.loadMedia.bind(session);

    session.loadMedia = (request) => {
      if (loads.length === 2) {
        mediaAvailable = false;

        return new Promise<string | undefined>((resolve) => {
          pendingUnburnLoads.push(() => {
            mediaAvailable = true;
            void baseLoadMedia(request).then(resolve);
          });
        });
      }

      return baseLoadMedia(request);
    };

    const lost: Array<string> = [];
    const sessionEnd = new AbortController();

    const started = await CastPlayback.start(
      sdk,
      session,
      controller,
      { title: "Harbour Lights", episode: null, imageUrl: null },
      (message) => {
        lost.push(message);
      },
      () => undefined,
      sessionEnd.signal,
    );

    if (Result.isFailure(started)) {
      throw new Error(`Expected cast start to succeed, got ${started.failure}`);
    }

    const cast = started.success;

    vi.useFakeTimers({ shouldAdvanceTime: true });

    try {
      // Burn ON hits transient error and schedules retry; far seek at 29s takes 2s so the original 30s mark passes mid-request.
      expect(controller.setSubtitleBurnIn(true)).toBe(true);
      await settles(() => service.negotiations.length === 3);

      await vi.advanceTimersByTimeAsync(29_000);
      cast.player.seek(600_000);
      await settles(() => service.negotiations.length === 4);
      await vi.advanceTimersByTimeAsync(2_500);

      // Next retry hits UnsupportedPlayback: cast stays alive, burn reverts, and burn error still surfaces.
      await vi.advanceTimersByTimeAsync(30_000);
      await settles(() => controller.getSnapshot().subtitleBurnError !== null);

      expect(lost).toStrictEqual([]);
      expect(controller.getSnapshot()).toMatchObject({
        subtitleId: "e5",
        subtitleBurnIn: false,
        subtitleBurnError: "Couldn’t burn subtitles into the video",
      });

      // Seek starts while Burn ON is queued; seek fails -> fallback negotiates Burn ON with shouldRevert=true and reverts on UnsupportedPlayback.
      cast.player.seek(900_000);
      expect(controller.setSubtitleBurnIn(true)).toBe(true);
      await settles(() => service.negotiations.length === 6);
      await settles(() => !controller.getSnapshot().subtitleBurnIn);

      expect(lost).toStrictEqual([]);
      expect(controller.getSnapshot().subtitleBurnError).toBe(
        "Couldn’t burn subtitles into the video",
      );

      // Burn ON loads, then Unburn starts loadMedia (no mediaSession while loading); selecting Off before ack clears TV tracks AFTER ack.
      expect(controller.setSubtitleBurnIn(true)).toBe(true);
      await settles(() => loads.length === 2);

      expect(controller.setSubtitleBurnIn(false)).toBe(true);
      await settles(() => pendingUnburnLoads.length === 1);
      controller.selectSubtitle(null);
      expect(trackEdits).toStrictEqual([]);

      pendingUnburnLoads.shift()?.();
      await settles(() => loads.length === 3 && trackEdits.length === 1);

      expect(lost).toStrictEqual([]);
      expect(controller.getSnapshot().subtitleId).toBeNull();
      expect(trackEdits).toStrictEqual([[]]);
    } finally {
      vi.useRealTimers();
      cast.stop(false);
      sessionEnd.abort();
      controller.dispose();
    }
  });

  it("supersedes a burn-in reload queued during startHandedOff so capacity refusal keeps subtitleBurnError", async () => {
    const service = await castMediaService((base) => [
      streamFor(base, "local"),
      streamFor(base, "cast-vtt"),
      { expired: new PlaybackTokenInvalid({ reason: "expired", message: "Ticket expired" }) },
      { refused: new TranscodeCapacityReached({ limit: 2 }) },
    ]);

    const element = new TestElement();
    const streams = recordingAttacher();
    let starts = 0;
    const pendingStarts: Array<() => void> = [];

    const controller = new PlaybackController(
      {
        play: {
          start: () => {
            starts += 1;

            if (starts === 2) {
              return new Promise<CoreStart>((resolve) => {
                pendingStarts.push(() => resolve(coreStart));
              });
            }

            return Promise.resolve(coreStart);
          },
          report: () => Promise.resolve({ applied: true, watched: false }),
        },
        mediaBaseUrl: service.base,
        sendDiagnostics: () => Promise.resolve(),
      },
      element,
      capabilities,
      streams,
      {
        titleId,
        episodeId: null,
        fileId: null,
        start: StartChoice.Beginning(),
        quality: "1080p",
        session: () => false,
      },
    );

    await controller.start();
    await settles(() => streams.urls.length === 1);
    controller.selectSubtitle("e5");

    const { sdk, session } = fakeCastEnvironment();
    const lost: Array<string> = [];
    const sessionEnd = new AbortController();

    const started = await CastPlayback.start(
      sdk,
      session,
      controller,
      { title: "Harbour Lights", episode: null, imageUrl: null },
      (message) => {
        lost.push(message);
      },
      () => undefined,
      sessionEnd.signal,
    );

    if (Result.isFailure(started)) {
      throw new Error(`Expected cast start to succeed, got ${started.failure}`);
    }

    const cast = started.success;

    // Trigger a quality reload whose ticket expired -> enters startHandedOff().
    controller.selectQuality("720p");
    await settles(() => pendingStarts.length === 1);

    // Queue burn-in while startHandedOff() is awaiting, then release startHandedOff().
    expect(controller.setSubtitleBurnIn(true)).toBe(true);
    pendingStarts.shift()?.();

    await settles(() => controller.getSnapshot().subtitleBurnError !== null);
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(lost).toStrictEqual([]);
    expect(starts).toBe(2);
    expect(service.negotiations).toHaveLength(4);
    expect(controller.getSnapshot()).toMatchObject({
      quality: "1080p",
      subtitleId: "e5",
      subtitleBurnIn: false,
      subtitleBurnError: "Couldn’t burn subtitles into the video",
    });

    cast.stop(false);
    sessionEnd.abort();
    controller.dispose();
  });
});
