import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";

import { type ClientDiagnosticsRequest, ViewerAction } from "@lar-media/contracts/diagnostics";
import type { ClientCapabilities } from "@lar-media/contracts/media-playback";
import {
  MEDIA_ROUTES,
  NegotiateResponse,
  SeekResponse,
  TranscodeCapacityReached,
  UnsupportedPlayback,
} from "@lar-media/contracts/media-playback";
import { Brand, Predicate, Schema } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { TimeRangesLike } from "./media-element-player";
import type { CoreStart } from "./play-session";
import { PlaybackController, PlaybackPhase, StartChoice } from "./playback-controller";
import type { PlaybackElement } from "./playback-controller";
import type { TrackPreferences } from "./preferred-tracks";
import type { QualityChoice } from "./quality";
import type { AttachedStream, StreamAttacher, StreamFailure } from "./stream-attachment";

const NOTHING_BUFFERED: TimeRangesLike = { length: 0, start: () => 0, end: () => 0 };

/**
 * A `<video>` element as the controller drives it: it plays at once when asked, and its position
 * moves only when set, as an element starved of data stands still.
 */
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

/** A stream attacher that records what it attached, and how to fail each stream. */
interface RecordingAttacher extends StreamAttacher {
  readonly urls: Array<string>;
  readonly failures: Array<(failure: StreamFailure) => void>;
  /** Whether each stream's segment request waits for the media service to answer. */
  waiting: boolean;
  /** How the next streams play: through hls.js, or Safari's own HLS in the element. */
  engine: AttachedStream["engine"];
}

/** Plays each stream in the element by recording its URL, as a stream that attaches and stays. */
const recordingAttacher = (element?: TestElement): RecordingAttacher => {
  const urls: Array<string> = [];
  const failures: Array<(failure: StreamFailure) => void> = [];

  const attacher: RecordingAttacher = {
    urls,
    failures,
    waiting: false,
    engine: "hls.js",
    preload: () => undefined,
    attach: (stream, _seconds, onFailure) => {
      urls.push(stream.url);
      failures.push(onFailure);

      // Browsers reset playbackRate to 1 when attaching a new media source.
      if (element !== undefined) element.playbackRate = 1;

      return Promise.resolve<AttachedStream>({
        engine: attacher.engine,
        reloadPlaylist: () => {
          if (element !== undefined) element.playbackRate = 1;

          return Promise.resolve();
        },
        waitingOnService: () => attacher.waiting,
        detach: () => undefined,
      });
    },
  };

  return attacher;
};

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

const capabilities: ClientCapabilities = {
  containers: ["mp4"],
  videoCodecs: [{ codec: "h264" }, { codec: "hevc", maxBitDepth: 10 }],
  audioCodecs: [{ codec: "aac", maxChannels: 2 }],
  maxWidth: 3840,
  maxHeight: 2160,
  hls: false,
  mse: true,
};

const encodeStream = Schema.encodeSync(Schema.toCodecJson(NegotiateResponse));

const encodeSeek = Schema.encodeSync(Schema.toCodecJson(SeekResponse));

const decodeStream = Schema.decodeUnknownSync(NegotiateResponse);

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
  connection: Schema.optional(Schema.Struct({ stalled: Schema.Boolean })),
});

const decodeNegotiation = Schema.decodeUnknownSync(Schema.fromJsonString(NegotiateBody));

const decodeStreamBody = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ streamId: Schema.String })),
);

const decodeAddress = Schema.decodeUnknownSync(Schema.Struct({ port: Schema.Int }));

/** The stream id named `name`, in the 22 characters the service's ids take. */
const idOf = (name: string): string => name.padEnd(22, "0");

/** The playlist of the stream named `name`. */
const playlistOf = (base: string, name: string): string =>
  `${base}/media/hls/${idOf(name)}/1/index.m3u8`;

/** An HLS stream named `name` with a picture `height` lines tall, from `startSeconds`. */
const hls = (base: string, name: string, height: number, startSeconds = 0) =>
  decodeStream({
    mode: "transcode-qsv",
    url: playlistOf(base, name),
    streamId: idOf(name),
    generation: 1,
    startSeconds,
    durationSeconds: 1500,
    video: { codec: "hevc", width: Math.round((height * 16) / 9), height, dynamicRange: "sdr" },
    transcode: { stages: [], changes: [] },
    subtitles: [],
    expiresAt: 4_102_444_800_000,
  });

/**
 * One answer of the media service to a negotiation, and the gate it waits for: a stream, a refusal
 * for want of a free transcode slot, or an unsupported playback refusal.
 */
type Answer = (
  | { readonly stream: NegotiateResponse }
  | { readonly refused: TranscodeCapacityReached }
  | { readonly unsupported: UnsupportedPlayback }
) & { readonly gate?: Promise<void> };

const encodeRefusal = Schema.encodeSync(Schema.toCodecJson(TranscodeCapacityReached));

const encodeUnsupported = Schema.encodeSync(Schema.toCodecJson(UnsupportedPlayback));

const bodyOf = (request: IncomingMessage): Promise<string> =>
  new Promise((resolve, reject) => {
    const chunks: Array<Buffer> = [];

    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });

const reply = (response: ServerResponse, status: number, json: string): void => {
  response.writeHead(status, {
    "content-type": "application/json",
    "access-control-allow-origin": "*",
  });
  response.end(json);
};

const servers: Array<Server> = [];

afterEach(async () => {
  vi.useRealTimers();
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
 * stream on a seek, within its generation or into a second one with `seeksInto: "a new generation"`,
 * and records the negotiations and stops it was sent.
 */
const mediaService = async (
  answers: (base: string) => ReadonlyArray<Answer>,
  seeksInto: "the same generation" | "a new generation" = "the same generation",
) => {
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

        if (answer.gate !== undefined) await answer.gate;

        if ("refused" in answer) {
          return reply(response, 503, JSON.stringify(encodeRefusal(answer.refused)));
        }

        if ("unsupported" in answer) {
          return reply(response, 422, JSON.stringify(encodeUnsupported(answer.unsupported)));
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
          generation: seeksInto === "a new generation" ? 2 : (stream.generation ?? 1),
          playlistUrl:
            seeksInto === "a new generation"
              ? stream.url.replace("/1/index.m3u8", "/2/index.m3u8")
              : stream.url,
          mode: stream.mode,
          video: stream.video,
          transcode: stream.transcode ?? { stages: [], changes: [] },
        });

        return reply(response, 200, JSON.stringify(moved));
      }

      if (request.url === MEDIA_ROUTES.stop) stops.push(decodeStreamBody(body).streamId);

      return reply(response, 200, "null");
    });
  });

  servers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const base = `http://127.0.0.1:${String(decodeAddress(server.address()).port)}`;

  script = answers(base);

  return { base, negotiations, stops };
};

/**
 * A controller playing the start from the beginning against `base` at `quality`, its streams
 * through hls.js or the element.
 */
const playing = (
  base: string,
  quality: QualityChoice,
  engine: AttachedStream["engine"] = "hls.js",
  options: {
    readonly start?: CoreStart;
    readonly session?: () => boolean;
    readonly preferences?: TrackPreferences;
  } = {},
) => {
  const element = new TestElement();
  const streams = recordingAttacher(element);

  streams.engine = engine;

  const controller = new PlaybackController(
    {
      play: {
        start: () => Promise.resolve(options.start ?? coreStart),
        report: () => Promise.resolve({ applied: true, watched: false }),
      },
      mediaBaseUrl: base,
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
      quality,
      session: options.session ?? (() => false),
      preferences: options.preferences,
    },
  );

  void controller.start();

  return { controller, element, streams, urls: streams.urls, failures: streams.failures };
};

/** Waits until `check` holds, for at most two seconds, on timers fake intervals leave real. */
const settles = async (check: () => boolean, tries = 200): Promise<void> => {
  if (check() || tries === 0) {
    expect(check()).toBe(true);

    return;
  }

  await new Promise((resolve) => setTimeout(resolve, 10));

  return settles(check, tries - 1);
};

/** Lets answers already on their way arrive, without moving the watchdog's clock. */
const shortly = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 50));

/** What each negotiation said of the stream it replaces; null where it sent nothing. */
const reportsOf = (negotiations: ReadonlyArray<typeof NegotiateBody.Type>) =>
  negotiations.map((negotiation) => negotiation.connection ?? null);

/** The stall watchdog's interval and clock, which the controller reads from its start. */
const fakeWatchdogClock = (): void => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
};

it("stops an initial stream that arrives after the player closes", async () => {
  const gate = Promise.withResolvers<void>();

  const service = await mediaService((base) => [
    { stream: hls(base, "late", 1080), gate: gate.promise },
  ]);

  const { controller, urls } = playing(service.base, "auto");

  await settles(() => service.negotiations.length === 1);
  controller.dispose();
  gate.resolve();

  await settles(() => service.stops.includes(idOf("late")));
  expect(urls).toEqual([]);
});

const viewerActionsOf = (batches: ReadonlyArray<ClientDiagnosticsRequest>) =>
  batches.flatMap((batch) =>
    batch.events.flatMap(({ observation }) =>
      Predicate.isTagged(observation, "ViewerActed") ? [observation] : [],
    ),
  );

describe("PlaybackController when a stream stands still", () => {
  it("on Auto, reports the stream it replaces after a stall as stalled, and the first and a seek's as not", async () => {
    fakeWatchdogClock();

    const answered = Promise.withResolvers<void>();

    const service = await mediaService((base) => [
      { stream: hls(base, "4k-1", 2160) },
      { stream: hls(base, "stale-1", 1080), gate: answered.promise },
      { stream: hls(base, "1080-1", 1080, 600) },
    ]);

    const { controller, urls } = playing(service.base, "auto");

    await settles(() => urls.length === 1);
    // The element played, and stands still from there for want of data.
    vi.advanceTimersByTime(7_000);
    await shortly();

    expect(service.negotiations).toHaveLength(1);

    vi.advanceTimersByTime(1_000);
    await settles(() => service.negotiations.length === 2);
    controller.player.seek(600_000);
    answered.resolve();
    await settles(() => urls.length === 2);

    expect(urls[1]).toBe(playlistOf(service.base, "1080-1"));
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

  it("on Auto, waits the longer limit after a stall that brought back the same stream", async () => {
    fakeWatchdogClock();

    const answered = Promise.withResolvers<void>();

    const service = await mediaService((base) => [
      { stream: hls(base, "4k-1", 2160) },
      { stream: hls(base, "4k-2", 2160), gate: answered.promise },
      { stream: hls(base, "4k-3", 2160) },
    ]);

    const { controller, urls, failures } = playing(service.base, "auto");

    await settles(() => urls.length === 1);
    vi.advanceTimersByTime(8_000);
    await settles(() => service.negotiations.length === 2);
    // The service ends the stream it replaces, so its pending request fails meanwhile.
    failures[0]?.({ kind: "http", status: 404 });
    answered.resolve();
    await settles(() => urls.length === 2);
    // Off Auto's limit for a second recovery: 15 s, twice.
    vi.advanceTimersByTime(29_000);
    await shortly();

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

  it("on Auto, starts no recovery while the stalled stream's renegotiation is in flight", async () => {
    fakeWatchdogClock();

    const answered = Promise.withResolvers<void>();

    const service = await mediaService((base) => [
      { stream: hls(base, "4k-1", 2160) },
      { stream: hls(base, "720-1", 720), gate: answered.promise },
      { stream: hls(base, "480-1", 480) },
    ]);

    const { controller, urls } = playing(service.base, "auto");

    await settles(() => urls.length === 1);
    vi.advanceTimersByTime(8_000);
    await settles(() => service.negotiations.length === 2);
    // The renegotiation takes longer than the Auto limit; the old stream stands still meanwhile.
    vi.advanceTimersByTime(20_000);
    answered.resolve();
    await settles(() => urls.length === 2);
    await shortly();

    expect(urls[1]).toBe(playlistOf(service.base, "720-1"));
    expect(reportsOf(service.negotiations)).toStrictEqual([{ stalled: false }, { stalled: true }]);
    controller.dispose();
  });

  it("on Auto, keeps a pause made while the stalled stream's renegotiation is in flight, and plays on when asked", async () => {
    fakeWatchdogClock();

    const answered = Promise.withResolvers<void>();

    const service = await mediaService((base) => [
      { stream: hls(base, "4k-1", 2160) },
      { stream: hls(base, "720-1", 720), gate: answered.promise },
    ]);

    const { controller, element, urls } = playing(service.base, "auto");

    await settles(() => urls.length === 1);
    vi.advanceTimersByTime(8_000);
    await settles(() => service.negotiations.length === 2);
    controller.output.pause();
    answered.resolve();
    await settles(() => urls.length === 2);
    await shortly();

    expect(urls[1]).toBe(playlistOf(service.base, "720-1"));
    expect(element.paused).toBe(true);

    await controller.output.play();

    expect(element.paused).toBe(false);
    expect(service.negotiations).toHaveLength(2);
    controller.dispose();
  });

  it("on Auto, waits as long as off Auto for an encode Safari's own HLS player plays", async () => {
    fakeWatchdogClock();

    const service = await mediaService((base) => [
      { stream: hls(base, "1080-1", 1080) },
      { stream: hls(base, "1080-2", 1080) },
    ]);

    const { controller, urls } = playing(service.base, "auto", "element");

    await settles(() => urls.length === 1);
    vi.advanceTimersByTime(14_000);
    await shortly();

    expect(service.negotiations).toHaveLength(1);

    vi.advanceTimersByTime(1_000);
    await settles(() => service.negotiations.length === 2);
    controller.dispose();
  });

  it("on Auto, counts no time the stream waits for the media service to answer", async () => {
    fakeWatchdogClock();

    const service = await mediaService((base) => [
      { stream: hls(base, "1080-1", 1080) },
      { stream: hls(base, "1080-2", 1080) },
    ]);

    const { controller, streams, urls } = playing(service.base, "auto");

    await settles(() => urls.length === 1);
    // The service's encoder runs late: the segment request has no answer yet.
    streams.waiting = true;
    vi.advanceTimersByTime(60_000);
    await shortly();

    expect(service.negotiations).toHaveLength(1);

    streams.waiting = false;
    vi.advanceTimersByTime(8_000);
    await settles(() => service.negotiations.length === 2);

    expect(reportsOf(service.negotiations)).toStrictEqual([{ stalled: false }, { stalled: true }]);
    controller.dispose();
  });

  it("at a chosen quality or Original, asks as before and never starts the stream again", async () => {
    fakeWatchdogClock();

    const service = await mediaService((base) => [
      { stream: hls(base, "720-1", 720) },
      { stream: hls(base, "original-1", 2160) },
    ]);

    const capped = playing(service.base, "720p");

    await settles(() => capped.urls.length === 1);

    const original = playing(service.base, "original");

    await settles(() => original.urls.length === 1);
    vi.advanceTimersByTime(300_000);
    await shortly();

    expect(service.negotiations).toHaveLength(2);
    expect(reportsOf(service.negotiations)).toStrictEqual([null, null]);
    expect(service.negotiations.map((negotiation) => negotiation.quality)).toStrictEqual([
      { maxHeight: 720, maxBitrate: 4_000_000 },
      undefined,
    ]);
    capped.controller.dispose();
    original.controller.dispose();
  });
});

describe("PlaybackController when a quality change is refused", () => {
  it("follows a failure the playing stream had meanwhile, as with no change in flight", async () => {
    const answered = Promise.withResolvers<void>();

    const service = await mediaService((base) => [
      { stream: hls(base, "1080-1", 1080) },
      { refused: new TranscodeCapacityReached({ limit: 2 }), gate: answered.promise },
      { stream: hls(base, "1080-2", 1080) },
    ]);

    const { controller, urls, failures } = playing(service.base, "1080p");

    await settles(() => urls.length === 1);
    controller.selectQuality("720p");
    await settles(() => service.negotiations.length === 2);
    // The stream fails for its own reasons: a service that refuses the change keeps it.
    failures[0]?.({ kind: "http", status: 404 });
    answered.resolve();
    await settles(() => urls.length === 2);

    expect(urls[1]).toBe(playlistOf(service.base, "1080-2"));
    expect(controller.getSnapshot().quality).toBe("1080p");
    expect(service.negotiations.map((negotiation) => negotiation.quality)).toStrictEqual([
      { maxHeight: 1080, maxBitrate: 10_000_000 },
      { maxHeight: 720, maxBitrate: 4_000_000 },
      { maxHeight: 1080, maxBitrate: 10_000_000 },
    ]);
    controller.dispose();
  });

  it("forgets a failure of a playlist a seek has since replaced", async () => {
    const refusal = new TranscodeCapacityReached({ limit: 2 });

    const answered = Promise.withResolvers<void>();

    const service = await mediaService(
      (base) => [
        { stream: hls(base, "1080-1", 1080) },
        { refused: refusal, gate: answered.promise },
        { refused: refusal },
      ],
      "a new generation",
    );

    const { controller, urls, failures } = playing(service.base, "1080p");

    await settles(() => urls.length === 1);
    controller.selectQuality("720p");
    await settles(() => service.negotiations.length === 2);
    // The first generation's playlist fails, and the seek then loads a second, which plays.
    failures[0]?.({ kind: "http", status: 403 });
    controller.player.seek(90_000);
    await settles(() => controller.getSnapshot().stream?.generation === 2);
    answered.resolve();
    await settles(() => service.negotiations.length === 3);
    await shortly();

    expect(PlaybackPhase.$is("Playing")(controller.getSnapshot().phase)).toBe(true);
    expect(controller.getSnapshot().quality).toBe("1080p");
    expect(controller.getSnapshot().stream?.generation).toBe(2);
    controller.dispose();
  });
});

const streamWithSubtitles = (base: string, name: string, audioStreamIndex: number) =>
  decodeStream({
    mode: "transcode-qsv",
    url: playlistOf(base, name),
    streamId: idOf(name),
    generation: 1,
    startSeconds: 0,
    durationSeconds: 1500,
    video: { codec: "hevc", width: 1920, height: 1080, dynamicRange: "sdr" },
    audio: { streamIndex: audioStreamIndex, codec: "aac", channels: 2 },
    transcode: { stages: [], changes: [] },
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
        url: `${base}/sub/e5.vtt`,
      },
      {
        id: "e6",
        source: "embedded",
        codec: "subrip",
        kind: "text",
        language: "spa",
        forced: false,
        default: false,
        hearingImpaired: false,
        url: `${base}/sub/e6.vtt`,
      },
    ],
    expiresAt: 4_102_444_800_000,
  });

const audioTrack = (index: number, language: string, isDefault = false) => ({
  index,
  codec: "aac",
  profile: null,
  channels: 2,
  channelLayout: "stereo",
  language,
  title: null,
  default: isDefault,
  bitRate: null,
});

const startForVersion = (
  id: CoreStart["file"]["id"],
  audio: CoreStart["file"]["probe"]["audio"],
  resumePositionMs = 0,
): CoreStart => ({
  ...coreStart,
  resumePositionMs,
  file: {
    ...coreStart.file,
    id,
    probe: {
      ...coreStart.file.probe,
      audio,
    },
  },
});

const textSubtitleStream = (
  base: string,
  name: string,
  audioStreamIndex: number,
  subtitles: ReadonlyArray<{ readonly id: string; readonly language: string }>,
) =>
  decodeStream({
    mode: "transcode-qsv",
    url: playlistOf(base, name),
    streamId: idOf(name),
    generation: 1,
    startSeconds: 0,
    durationSeconds: 1500,
    video: { codec: "hevc", width: 1920, height: 1080, dynamicRange: "sdr" },
    audio: { streamIndex: audioStreamIndex, codec: "aac", channels: 2 },
    transcode: { stages: [], changes: [] },
    subtitles: subtitles.map((subtitle) => ({
      id: subtitle.id,
      source: "embedded" as const,
      codec: "subrip",
      kind: "text" as const,
      language: subtitle.language,
      forced: false,
      default: false,
      hearingImpaired: false,
      url: `${base}/sub/${subtitle.id}.vtt`,
    })),
    expiresAt: 4_102_444_800_000,
  });

const bitmapSubtitleStream = (base: string, name: string, startSeconds = 0, audioStreamIndex = 1) =>
  decodeStream({
    mode: "transcode-qsv",
    url: playlistOf(base, name),
    streamId: idOf(name),
    generation: 1,
    startSeconds,
    durationSeconds: 1500,
    video: { codec: "hevc", width: 1920, height: 1080, dynamicRange: "sdr" },
    audio: { streamIndex: audioStreamIndex, codec: "aac", channels: 2 },
    transcode: { stages: [], changes: [] },
    subtitles: [
      {
        id: "b7",
        source: "embedded",
        codec: "hdmv_pgs_subtitle",
        kind: "bitmap",
        language: "eng",
        forced: false,
        default: false,
        hearingImpaired: false,
      },
    ],
    expiresAt: 4_102_444_800_000,
  });

describe("PlaybackController preferred tracks and playback speed", () => {
  it("applies preferred audioLanguage and subtitleLanguage without overriding user choices", async () => {
    const startWithTracks: CoreStart = {
      ...coreStart,
      file: {
        ...coreStart.file,
        probe: {
          ...coreStart.file.probe,
          audio: [
            {
              index: 1,
              codec: "aac",
              profile: null,
              channels: 2,
              channelLayout: "stereo",
              language: "eng",
              title: null,
              default: true,
              bitRate: null,
            },
            {
              index: 2,
              codec: "aac",
              profile: null,
              channels: 2,
              channelLayout: "stereo",
              language: "spa",
              title: null,
              default: false,
              bitRate: null,
            },
          ],
        },
      },
    };

    const service = await mediaService((base) => [
      { stream: streamWithSubtitles(base, "init-1", 2) },
      { stream: streamWithSubtitles(base, "audio-1", 1) },
      { stream: streamWithSubtitles(base, "quality-1", 1) },
    ]);

    const { controller, urls } = playing(service.base, "1080p", "hls.js", {
      start: startWithTracks,
      preferences: { audioLanguage: "es", subtitleLanguage: "es" },
    });

    await settles(() => urls.length === 1);
    expect(service.negotiations[0]?.audioStreamIndex).toBe(2);
    expect(controller.getSnapshot().audioStreamIndex).toBe(2);
    expect(controller.getSnapshot().subtitleId).toBe("e6");

    controller.selectSubtitle(null);
    controller.selectAudio(1);
    await settles(() => urls.length === 2);

    expect(service.negotiations[1]?.audioStreamIndex).toBe(1);
    expect(controller.getSnapshot().audioStreamIndex).toBe(1);
    expect(controller.getSnapshot().subtitleId).toBeNull();

    controller.selectQuality("720p");
    await settles(() => urls.length === 3);

    expect(service.negotiations[2]?.audioStreamIndex).toBe(1);
    expect(controller.getSnapshot().subtitleId).toBeNull();
    controller.dispose();
  });

  it("clamps playback speed and preserves it across stream re-attachments and playlist reloads", async () => {
    const service = await mediaService(
      (base) => [{ stream: hls(base, "1080-1", 1080) }, { stream: hls(base, "720-1", 720) }],
      "a new generation",
    );

    const { controller, element, urls } = playing(service.base, "1080p");

    await settles(() => urls.length === 1);
    expect(controller.getSnapshot().playbackRate).toBe(1);
    expect(element.playbackRate).toBe(1);

    controller.setPlaybackRate(5);
    expect(controller.getSnapshot().playbackRate).toBe(2);
    expect(element.playbackRate).toBe(2);

    controller.setPlaybackRate(0.1);
    expect(controller.getSnapshot().playbackRate).toBe(0.5);
    expect(element.playbackRate).toBe(0.5);

    controller.setPlaybackRate(1.5);
    expect(controller.getSnapshot().playbackRate).toBe(1.5);
    expect(element.playbackRate).toBe(1.5);

    // Renegotiating attaches a new stream; the browser resets element.playbackRate to 1 on attach.
    controller.selectQuality("720p");
    await settles(() => urls.length === 2);
    expect(controller.getSnapshot().playbackRate).toBe(1.5);
    expect(element.playbackRate).toBe(1.5);

    // Seeking into a new generation reloads the playlist, which also resets element.playbackRate.
    controller.player.seek(90_000);
    await settles(() => controller.getSnapshot().stream?.generation === 2);
    expect(controller.getSnapshot().playbackRate).toBe(1.5);
    expect(element.playbackRate).toBe(1.5);

    controller.dispose();
  });

  it("starts the next playback at normal speed", async () => {
    const service = await mediaService((base) => [
      { stream: hls(base, "first", 1080) },
      { stream: hls(base, "next", 1080) },
    ]);

    const first = playing(service.base, "auto");

    await settles(() => first.urls.length === 1);
    first.controller.setPlaybackRate(1.5);
    expect(first.element.playbackRate).toBe(1.5);
    first.controller.dispose();

    const next = playing(service.base, "auto");

    await settles(() => next.urls.length === 1);
    expect(next.controller.getSnapshot().playbackRate).toBe(1);
    expect(next.element.playbackRate).toBe(1);
    next.controller.dispose();
  });

  it("resets playback speed to 1 and disables changes during Chromecast hand-off and Watch Together", async () => {
    const service = await mediaService((base) => [{ stream: hls(base, "1080-1", 1080) }]);
    let inSession = false;

    const { controller, element, urls } = playing(service.base, "1080p", "hls.js", {
      session: () => inSession,
    });

    await settles(() => urls.length === 1);

    controller.setPlaybackRate(2);
    expect(controller.getSnapshot().playbackRate).toBe(2);
    expect(element.playbackRate).toBe(2);

    // Entering a Watch Together session resets speed and ignores non-1 rates.
    inSession = true;
    controller.setPlaybackRate(1.5);
    expect(controller.getSnapshot().playbackRate).toBe(1);
    expect(element.playbackRate).toBe(1);

    // Leaving Watch Together allows speed changes again; handing off to Chromecast resets to 1.
    inSession = false;
    controller.setPlaybackRate(1.25);
    expect(controller.getSnapshot().playbackRate).toBe(1.25);
    expect(element.playbackRate).toBe(1.25);

    controller.handOff();
    expect(controller.getSnapshot().playbackRate).toBe(1);
    expect(element.playbackRate).toBe(1);

    controller.setPlaybackRate(2);
    expect(controller.getSnapshot().playbackRate).toBe(1);
    expect(element.playbackRate).toBe(1);

    controller.dispose();
  });

  it("re-resolves audioStreamIndex when switching versions at the resume prompt", async () => {
    const fileAId = Brand.nominal<CoreStart["file"]["id"]>()("fileA");
    const fileBId = Brand.nominal<CoreStart["file"]["id"]>()("fileB");
    const fileCId = Brand.nominal<CoreStart["file"]["id"]>()("fileC");

    const startsByFile = new Map<CoreStart["file"]["id"], CoreStart>([
      [
        fileAId,
        startForVersion(fileAId, [audioTrack(1, "eng", true), audioTrack(5, "spa")], 120_000),
      ],
      [
        fileBId,
        startForVersion(fileBId, [audioTrack(1, "eng", true), audioTrack(2, "es-MX")], 120_000),
      ],
      [fileCId, startForVersion(fileCId, [audioTrack(1, "eng", true)], 120_000)],
    ]);

    const service = await mediaService((base) => [
      { stream: streamWithSubtitles(base, "ver-c", 1) },
      { stream: streamWithSubtitles(base, "ver-b", 1) },
    ]);

    const element = new TestElement();
    const streams = recordingAttacher(element);

    const controller = new PlaybackController(
      {
        play: {
          start: (args) => {
            const picked =
              (args.fileId !== undefined ? startsByFile.get(args.fileId) : undefined) ??
              startsByFile.get(fileAId);

            if (picked === undefined) return Promise.reject(new Error("missing test file"));

            return Promise.resolve(picked);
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
        fileId: fileAId,
        start: StartChoice.Ask(),
        quality: "1080p",
        session: () => false,
        preferences: { audioLanguage: "es", subtitleLanguage: null },
      },
    );

    await controller.start();
    expect(PlaybackPhase.$is("Choosing")(controller.getSnapshot().phase)).toBe(true);
    expect(controller.getSnapshot().audioStreamIndex).toBe(5);

    // Switch at the resume prompt to version B where Spanish is at stream index 2 (not 5).
    expect(controller.selectVersion(fileBId)).toBe(true);
    await settles(
      () =>
        PlaybackPhase.$is("Choosing")(controller.getSnapshot().phase) &&
        controller.getSnapshot().coreStart?.file.id === fileBId,
    );
    expect(controller.getSnapshot().audioStreamIndex).toBe(2);

    // Switch at the resume prompt to version C which has no Spanish track at all.
    expect(controller.selectVersion(fileCId)).toBe(true);
    await settles(
      () =>
        PlaybackPhase.$is("Choosing")(controller.getSnapshot().phase) &&
        controller.getSnapshot().coreStart?.file.id === fileCId,
    );
    expect(controller.getSnapshot().audioStreamIndex).toBeNull();

    // Choosing resume negotiates version C without carrying stale index 5 from version A.
    controller.choose("resume");
    await settles(() => streams.urls.length === 1);
    expect(service.negotiations[0]?.audioStreamIndex).toBeUndefined();

    // Switch mid-playback back to version B: carried English (`eng`) matches `eng` and `en` alike.
    expect(controller.selectVersion(fileBId)).toBe(true);
    await settles(() => streams.urls.length === 2);
    expect(service.negotiations[1]?.audioStreamIndex).toBe(1);

    controller.dispose();
  });

  it("canonicalizes language tags when carrying audio and text subtitles across version switches", async () => {
    const fileAId = Brand.nominal<CoreStart["file"]["id"]>()("verA");
    const fileBId = Brand.nominal<CoreStart["file"]["id"]>()("verB");

    const startA = startForVersion(fileAId, [audioTrack(1, "en", true), audioTrack(2, "fr")]);
    const startB = startForVersion(fileBId, [audioTrack(3, "eng", true), audioTrack(4, "fra")]);

    const service = await mediaService((base) => [
      { stream: textSubtitleStream(base, "carry-a", 2, [{ id: "sub-en", language: "en" }]) },
      { stream: textSubtitleStream(base, "carry-b", 4, [{ id: "sub-eng", language: "eng" }]) },
    ]);

    const element = new TestElement();
    const streams = recordingAttacher(element);

    const controller = new PlaybackController(
      {
        play: {
          start: (args) => Promise.resolve(args.fileId === fileBId ? startB : startA),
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
        fileId: fileAId,
        start: StartChoice.Beginning(),
        quality: "1080p",
        session: () => false,
        preferences: { audioLanguage: "fr", subtitleLanguage: "en" },
      },
    );

    await controller.start();
    await settles(() => streams.urls.length === 1);
    expect(controller.getSnapshot().audioStreamIndex).toBe(2);
    expect(controller.getSnapshot().subtitleId).toBe("sub-en");

    expect(controller.selectVersion(fileBId)).toBe(true);
    await settles(() => streams.urls.length === 2);

    expect(service.negotiations[1]?.audioStreamIndex).toBe(4);
    expect(controller.getSnapshot().audioStreamIndex).toBe(4);
    expect(controller.getSnapshot().subtitleId).toBe("sub-eng");

    controller.dispose();
  });

  it("does not apply delayed bitmap subtitle preference after explicit Off during startup", async () => {
    const service = await mediaService((base) => [
      { stream: bitmapSubtitleStream(base, "bmp-1") },
      { stream: bitmapSubtitleStream(base, "bmp-2") },
    ]);

    const element = new TestElement();
    const attachGate = Promise.withResolvers<void>();
    const urls: Array<string> = [];

    const gatedAttacher: StreamAttacher = {
      preload: () => undefined,
      attach: async (stream) => {
        urls.push(stream.url);
        await attachGate.promise;

        return {
          engine: "hls.js",
          reloadPlaylist: () => Promise.resolve(),
          waitingOnService: () => false,
          detach: () => undefined,
        };
      },
    };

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
      gatedAttacher,
      {
        titleId,
        episodeId: null,
        fileId: null,
        start: StartChoice.Beginning(),
        quality: "1080p",
        session: () => false,
        preferences: { audioLanguage: null, subtitleLanguage: "en" },
      },
    );

    const started = controller.start();

    // Wait until initial negotiation finishes and attachment is in flight, before bitmap burn-in runs.
    await settles(() => urls.length === 1);

    // User explicitly selects Off while startup attachment is still in flight.
    controller.selectSubtitle(null);
    attachGate.resolve();
    await started;
    await shortly();

    expect(controller.getSnapshot().subtitleId).toBeNull();
    expect(service.negotiations).toHaveLength(1);
    expect(service.negotiations[0]?.burnInSubtitle).toBeUndefined();

    controller.dispose();
  });

  it("preserves start position and paused intent during initial bitmap subtitle burn-in", async () => {
    const service = await mediaService((base) => [
      { stream: bitmapSubtitleStream(base, "wt-init", 120) },
      { stream: bitmapSubtitleStream(base, "wt-burnin", 120) },
    ]);

    const element = new TestElement();
    const streams = recordingAttacher(element);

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
        start: StartChoice.At({ positionMs: () => 120_000, play: () => false }),
        quality: "1080p",
        session: () => true,
        preferences: { audioLanguage: null, subtitleLanguage: "en" },
      },
    );

    await controller.start();
    await settles(() => streams.urls.length === 2);
    await shortly();

    expect(service.negotiations).toHaveLength(2);
    expect(service.negotiations[0]?.startSeconds).toBe(120);
    expect(service.negotiations[0]?.burnInSubtitle).toBeUndefined();
    expect(service.negotiations[1]?.startSeconds).toBe(120);
    expect(service.negotiations[1]?.burnInSubtitle).toBe("b7");
    expect(controller.getSnapshot().subtitleId).toBe("b7");
    expect(element.paused).toBe(true);
    expect(PlaybackPhase.$is("Preparing")(controller.getSnapshot().phase)).toBe(true);

    controller.dispose();
  });

  it("preserves start position and paused intent when turning subtitles Off while initial burn-in is in flight", async () => {
    const burnInGate = Promise.withResolvers<void>();

    const service = await mediaService((base) => [
      { stream: bitmapSubtitleStream(base, "wt-init", 120) },
      { stream: bitmapSubtitleStream(base, "wt-burnin", 120), gate: burnInGate.promise },
      { stream: bitmapSubtitleStream(base, "wt-off", 120) },
      { stream: bitmapSubtitleStream(base, "wt-later", 240) },
    ]);

    const element = new TestElement();
    const streams = recordingAttacher(element);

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
        start: StartChoice.At({ positionMs: () => 120_000, play: () => false }),
        quality: "1080p",
        session: () => true,
        preferences: { audioLanguage: null, subtitleLanguage: "en" },
      },
    );

    await controller.start();
    await settles(() => service.negotiations.length === 2);
    expect(service.negotiations[1]?.burnInSubtitle).toBe("b7");

    // Turn subtitles Off while the initial burn-in negotiation is still in flight.
    controller.selectSubtitle(null);
    await settles(() => streams.urls.length === 2);

    // Let the superseded burn-in negotiation finish afterwards and confirm it is ignored.
    burnInGate.resolve();
    await shortly();

    expect(service.negotiations).toHaveLength(3);
    expect(service.negotiations.map((negotiation) => negotiation.startSeconds)).toStrictEqual([
      120, 120, 120,
    ]);
    expect(service.negotiations.map((negotiation) => negotiation.burnInSubtitle)).toStrictEqual([
      undefined,
      "b7",
      undefined,
    ]);
    expect(streams.urls).toStrictEqual([
      playlistOf(service.base, "wt-init"),
      playlistOf(service.base, "wt-off"),
    ]);
    expect(controller.getSnapshot().subtitleId).toBeNull();
    expect(element.paused).toBe(true);
    expect(PlaybackPhase.$is("Preparing")(controller.getSnapshot().phase)).toBe(true);

    // Once playback renders its first frame past startup, the startup target clears.
    element.currentTime = 240;
    element.dispatchEvent(new Event("loadeddata"));
    controller.selectSubtitle("b7");
    await settles(() => streams.urls.length === 3);

    expect(service.negotiations[3]?.startSeconds).toBe(240);
    expect(service.negotiations[3]?.burnInSubtitle).toBe("b7");
    expect(element.paused).toBe(true);

    controller.dispose();
  });

  it("keeps startup position and paused intent when an automatic initial seeking event fires before loadeddata", async () => {
    const burnInGate = Promise.withResolvers<void>();

    const service = await mediaService((base) => [
      { stream: bitmapSubtitleStream(base, "wt-init", 120) },
      { stream: bitmapSubtitleStream(base, "wt-burnin", 120), gate: burnInGate.promise },
      { stream: bitmapSubtitleStream(base, "wt-off", 120) },
    ]);

    const element = new TestElement();
    const streams = recordingAttacher(element);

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
        start: StartChoice.At({ positionMs: () => 120_000, play: () => false }),
        quality: "1080p",
        session: () => true,
        preferences: { audioLanguage: null, subtitleLanguage: "en" },
      },
    );

    await controller.start();
    await settles(() => service.negotiations.length === 2);
    expect(service.negotiations[1]?.burnInSubtitle).toBe("b7");

    // Browser fires an automatic initial seeking event for the start offset before loadeddata.
    element.dispatchEvent(new Event("seeking"));

    // Turning subtitles Off before loadeddata keeps the paused startup target at 120s.
    controller.selectSubtitle(null);
    await settles(() => streams.urls.length === 2);

    burnInGate.resolve();
    await shortly();

    expect(service.negotiations).toHaveLength(3);
    expect(service.negotiations.map((negotiation) => negotiation.startSeconds)).toStrictEqual([
      120, 120, 120,
    ]);
    expect(service.negotiations.map((negotiation) => negotiation.burnInSubtitle)).toStrictEqual([
      undefined,
      "b7",
      undefined,
    ]);
    expect(streams.urls).toStrictEqual([
      playlistOf(service.base, "wt-init"),
      playlistOf(service.base, "wt-off"),
    ]);
    expect(controller.getSnapshot().subtitleId).toBeNull();
    expect(element.paused).toBe(true);
    expect(PlaybackPhase.$is("Preparing")(controller.getSnapshot().phase)).toBe(true);

    controller.dispose();
  });

  it("clears startup target on loadeddata even when an in-flight burn-in negotiation is later refused", async () => {
    const burnInGate = Promise.withResolvers<void>();

    const service = await mediaService((base) => [
      { stream: bitmapSubtitleStream(base, "wt-init", 120, 1) },
      { refused: new TranscodeCapacityReached({ limit: 2 }), gate: burnInGate.promise },
      { stream: bitmapSubtitleStream(base, "wt-audio-2", 240, 2) },
    ]);

    const element = new TestElement();
    const streams = recordingAttacher(element);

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
        start: StartChoice.At({ positionMs: () => 120_000, play: () => false }),
        quality: "1080p",
        session: () => true,
        preferences: { audioLanguage: null, subtitleLanguage: "en" },
      },
    );

    await controller.start();
    await settles(() => service.negotiations.length === 2);
    expect(service.negotiations[1]?.burnInSubtitle).toBe("b7");

    // Stream 1 renders its first frame while burn-in negotiation is still in flight.
    element.currentTime = 120;
    element.dispatchEvent(new Event("loadeddata"));
    expect(PlaybackPhase.$is("Playing")(controller.getSnapshot().phase)).toBe(true);

    // Burn-in is refused; stream 1 remains active and playback advances to 240s.
    burnInGate.resolve();
    await settles(() => controller.getSnapshot().subtitleId === null);

    element.currentTime = 240;
    controller.selectAudio(2);
    await settles(() => streams.urls.length === 2);

    expect(service.negotiations).toHaveLength(3);
    expect(service.negotiations[2]?.startSeconds).toBe(240);
    expect(service.negotiations[2]?.audioStreamIndex).toBe(2);
    expect(service.negotiations[2]?.burnInSubtitle).toBeUndefined();
    expect(controller.getSnapshot().audioStreamIndex).toBe(2);
    expect(element.paused).toBe(true);

    controller.dispose();
  });

  it("prefers exact language tags over base-language fallbacks when carrying tracks across versions", async () => {
    const fileAId = Brand.nominal<CoreStart["file"]["id"]>()("zhVerA");
    const fileBId = Brand.nominal<CoreStart["file"]["id"]>()("zhVerB");

    const startA = startForVersion(fileAId, [audioTrack(1, "zh-CN", true), audioTrack(2, "zh-HK")]);
    const startB = startForVersion(fileBId, [audioTrack(3, "zh-CN", true), audioTrack(4, "zh-HK")]);

    const service = await mediaService((base) => [
      {
        stream: textSubtitleStream(base, "zh-a", 2, [
          { id: "sub-hans-a", language: "zh-Hans" },
          { id: "sub-hant-a", language: "zh-Hant" },
        ]),
      },
      {
        stream: textSubtitleStream(base, "zh-b", 4, [
          { id: "sub-hans-b", language: "zh-Hans" },
          { id: "sub-hant-b", language: "zh-Hant" },
        ]),
      },
    ]);

    const batches: Array<ClientDiagnosticsRequest> = [];
    const element = new TestElement();
    const streams = recordingAttacher(element);

    const controller = new PlaybackController(
      {
        play: {
          start: (args) => Promise.resolve(args.fileId === fileBId ? startB : startA),
          report: () => Promise.resolve({ applied: true, watched: false }),
        },
        mediaBaseUrl: service.base,
        sendDiagnostics: (request) => {
          batches.push(request);

          return Promise.resolve();
        },
      },
      element,
      capabilities,
      streams,
      {
        titleId,
        episodeId: null,
        fileId: fileAId,
        start: StartChoice.Beginning(),
        quality: "1080p",
        session: () => false,
        preferences: { audioLanguage: "zh-HK", subtitleLanguage: "zh-Hant" },
      },
    );

    await controller.start();
    await settles(() => streams.urls.length === 1);
    expect(service.negotiations[0]?.audioStreamIndex).toBe(2);
    expect(controller.getSnapshot().audioStreamIndex).toBe(2);
    expect(controller.getSnapshot().subtitleId).toBe("sub-hant-a");

    expect(controller.selectVersion(fileBId)).toBe(true);
    await settles(() => streams.urls.length === 2);

    expect(service.negotiations[1]?.audioStreamIndex).toBe(4);
    expect(controller.getSnapshot().audioStreamIndex).toBe(4);
    expect(controller.getSnapshot().subtitleId).toBe("sub-hant-b");

    controller.dispose();
    await settles(() => batches.length > 0);
    expect(viewerActionsOf(batches).map(({ action }) => action)).toStrictEqual([
      ViewerAction.cases.Version.make({}),
    ]);
  });
});

const mixedSubtitleStream = (
  base: string,
  name: string,
  options: {
    readonly startSeconds?: number;
    readonly audioStreamIndex?: number;
    readonly burnedInSubtitle?: string;
  } = {},
) =>
  decodeStream({
    mode: "transcode-qsv",
    url: playlistOf(base, name),
    streamId: idOf(name),
    generation: 1,
    startSeconds: options.startSeconds ?? 0,
    durationSeconds: 1500,
    video: { codec: "hevc", width: 1920, height: 1080, dynamicRange: "sdr" },
    audio: { streamIndex: options.audioStreamIndex ?? 1, codec: "aac", channels: 2 },
    transcode: { stages: [], changes: [] },
    burnedInSubtitle: options.burnedInSubtitle,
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
        url: `${base}/sub/e5.vtt`,
      },
      {
        id: "e6",
        source: "embedded",
        codec: "subrip",
        kind: "text",
        language: "spa",
        forced: false,
        default: false,
        hearingImpaired: false,
        url: `${base}/sub/e6.vtt`,
      },
      {
        id: "b7",
        source: "embedded",
        codec: "hdmv_pgs_subtitle",
        kind: "bitmap",
        language: "eng",
        forced: false,
        default: false,
        hearingImpaired: false,
      },
      {
        id: "a8",
        source: "embedded",
        codec: "ass",
        kind: "text",
        language: "jpn",
        forced: false,
        default: false,
        hearingImpaired: false,
        url: `${base}/sub/a8.vtt`,
      },
    ],
    expiresAt: 4_102_444_800_000,
  });

describe("PlaybackController manual subtitle burn-in", () => {
  it("burns in and unburns a plain text subtitle at the current position, preserving play/pause intent and subtitle delay", async () => {
    const service = await mediaService((base) => [
      { stream: mixedSubtitleStream(base, "init") },
      {
        stream: mixedSubtitleStream(base, "burn-playing", {
          startSeconds: 45,
          burnedInSubtitle: "e5",
        }),
      },
      { stream: mixedSubtitleStream(base, "unburn-paused", { startSeconds: 72 }) },
      {
        stream: mixedSubtitleStream(base, "burn-paused", {
          startSeconds: 90,
          burnedInSubtitle: "e5",
        }),
      },
      { stream: mixedSubtitleStream(base, "unburn-playing", { startSeconds: 110 }) },
    ]);

    const { controller, element, urls } = playing(service.base, "1080p");

    await settles(() => urls.length === 1);
    expect(controller.setSubtitleBurnIn(true)).toBe(false);

    controller.selectSubtitle("e5");
    expect(controller.getSnapshot().subtitleId).toBe("e5");
    expect(controller.getSnapshot().subtitleBurnIn).toBe(false);
    expect(controller.setSubtitleDelay(600)).toBe(true);
    expect(controller.getSnapshot().subtitleDelayMs).toBe(600);

    // Burn in while playing at 45s.
    element.currentTime = 45;
    expect(controller.setSubtitleBurnIn(true)).toBe(true);
    expect(controller.setSubtitleBurnIn(true)).toBe(false);
    expect(controller.getSnapshot().subtitleBurnIn).toBe(true);
    expect(controller.getSnapshot().subtitleDelayMs).toBe(0);
    expect(controller.setSubtitleDelay(200)).toBe(false);

    await settles(() => urls.length === 2);
    expect(service.negotiations[1]?.burnInSubtitle).toBe("e5");
    expect(service.negotiations[1]?.startSeconds).toBe(45);
    expect(element.paused).toBe(false);
    expect(controller.getSnapshot().stream?.burnedInSubtitle).toBe("e5");
    expect(controller.getSnapshot().subtitleBurnIn).toBe(true);
    expect(controller.getSnapshot().subtitleDelayMs).toBe(0);

    // Pause, then unburn at 72s: stays paused and restores stored subtitle delay.
    controller.player.pause();
    element.currentTime = 72;
    expect(controller.setSubtitleBurnIn(false)).toBe(true);
    expect(controller.setSubtitleBurnIn(false)).toBe(false);
    expect(controller.getSnapshot().subtitleBurnIn).toBe(false);
    expect(controller.getSnapshot().subtitleDelayMs).toBe(600);

    await settles(() => urls.length === 3);
    expect(service.negotiations[2]?.burnInSubtitle).toBeUndefined();
    expect(service.negotiations[2]?.startSeconds).toBe(72);
    expect(element.paused).toBe(true);
    expect(controller.getSnapshot().stream?.burnedInSubtitle).toBeUndefined();
    expect(controller.getSnapshot().subtitleBurnIn).toBe(false);
    expect(controller.getSnapshot().subtitleDelayMs).toBe(600);
    expect(controller.setSubtitleDelay(-300)).toBe(true);
    expect(controller.getSnapshot().subtitleDelayMs).toBe(-300);

    // Burn in while paused at 90s: stays paused.
    element.currentTime = 90;
    expect(controller.setSubtitleBurnIn(true)).toBe(true);
    await settles(() => urls.length === 4);
    expect(service.negotiations[3]?.burnInSubtitle).toBe("e5");
    expect(service.negotiations[3]?.startSeconds).toBe(90);
    expect(element.paused).toBe(true);

    // Resume, then unburn while playing at 110s: stays playing and restores -300ms delay.
    await controller.player.play();
    element.currentTime = 110;
    expect(controller.setSubtitleBurnIn(false)).toBe(true);
    await settles(() => urls.length === 5);
    expect(service.negotiations[4]?.burnInSubtitle).toBeUndefined();
    expect(service.negotiations[4]?.startSeconds).toBe(110);
    expect(element.paused).toBe(false);
    expect(controller.getSnapshot().subtitleDelayMs).toBe(-300);

    controller.dispose();
  });

  it("rejects unburning mandatory bitmap and styled ASS subtitle tracks without negotiating", async () => {
    const service = await mediaService((base) => [
      { stream: mixedSubtitleStream(base, "init") },
      { stream: mixedSubtitleStream(base, "pgs", { burnedInSubtitle: "b7" }) },
      { stream: mixedSubtitleStream(base, "ass", { burnedInSubtitle: "a8" }) },
    ]);

    const { controller, urls } = playing(service.base, "1080p");

    await settles(() => urls.length === 1);

    controller.selectSubtitle("b7");
    await settles(() => urls.length === 2);
    expect(controller.getSnapshot().subtitleBurnIn).toBe(true);
    expect(controller.setSubtitleBurnIn(false)).toBe(false);
    expect(controller.setSubtitleBurnIn(true)).toBe(false);
    expect(controller.getSnapshot().subtitleBurnIn).toBe(true);
    expect(service.negotiations).toHaveLength(2);

    controller.selectSubtitle("a8");
    await settles(() => urls.length === 3);
    expect(controller.getSnapshot().subtitleBurnIn).toBe(true);
    expect(controller.setSubtitleBurnIn(false)).toBe(false);
    expect(controller.setSubtitleBurnIn(true)).toBe(false);
    expect(controller.getSnapshot().subtitleBurnIn).toBe(true);
    expect(service.negotiations).toHaveLength(3);

    controller.dispose();
  });

  it("keeps manual burn-in when re-selecting the same track, and unburns when switching to another text track or Off", async () => {
    const service = await mediaService((base) => [
      { stream: mixedSubtitleStream(base, "init") },
      { stream: mixedSubtitleStream(base, "burn-e5", { burnedInSubtitle: "e5" }) },
      { stream: mixedSubtitleStream(base, "switch-e6") },
      { stream: mixedSubtitleStream(base, "burn-e6", { burnedInSubtitle: "e6" }) },
      { stream: mixedSubtitleStream(base, "off") },
    ]);

    const { controller, urls } = playing(service.base, "1080p");

    await settles(() => urls.length === 1);

    controller.selectSubtitle("e5");
    expect(controller.setSubtitleBurnIn(true)).toBe(true);
    await settles(() => urls.length === 2);

    // Re-selecting the same track is a no-op and preserves burn-in.
    controller.selectSubtitle("e5");
    await shortly();
    expect(service.negotiations).toHaveLength(2);
    expect(controller.getSnapshot().subtitleId).toBe("e5");
    expect(controller.getSnapshot().subtitleBurnIn).toBe(true);

    // Switching to another plain text track negotiates unburned.
    controller.selectSubtitle("e6");
    await settles(() => urls.length === 3);
    expect(service.negotiations[2]?.burnInSubtitle).toBeUndefined();
    expect(controller.getSnapshot().subtitleId).toBe("e6");
    expect(controller.getSnapshot().subtitleBurnIn).toBe(false);

    // Burn in e6, then switch to Off: negotiates unburned.
    expect(controller.setSubtitleBurnIn(true)).toBe(true);
    await settles(() => urls.length === 4);
    expect(controller.getSnapshot().subtitleBurnIn).toBe(true);

    controller.selectSubtitle(null);
    await settles(() => urls.length === 5);
    expect(service.negotiations[4]?.burnInSubtitle).toBeUndefined();
    expect(controller.getSnapshot().subtitleId).toBeNull();
    expect(controller.getSnapshot().subtitleBurnIn).toBe(false);

    controller.dispose();
  });

  it("reverts and reports subtitleBurnError when manual burn-in or unburn is refused by the server", async () => {
    const service = await mediaService((base) => [
      { stream: mixedSubtitleStream(base, "init") },
      { refused: new TranscodeCapacityReached({ limit: 2 }) },
      { unsupported: new UnsupportedPlayback({ reason: "no-transcode-target" }) },
      { stream: mixedSubtitleStream(base, "burned", { burnedInSubtitle: "e5" }) },
      { refused: new TranscodeCapacityReached({ limit: 2 }) },
    ]);

    const { controller, urls } = playing(service.base, "1080p");

    await settles(() => urls.length === 1);
    controller.selectSubtitle("e5");

    // Refused with TranscodeCapacityReached on manual burn-in.
    expect(controller.setSubtitleBurnIn(true)).toBe(true);
    await settles(() => controller.getSnapshot().subtitleBurnError !== null);
    expect(controller.getSnapshot().subtitleId).toBe("e5");
    expect(controller.getSnapshot().subtitleBurnIn).toBe(false);
    expect(controller.getSnapshot().subtitleBurnError).toBe(
      "Couldn’t burn subtitles into the video",
    );

    // Next action clears subtitleBurnError, then UnsupportedPlayback refusal sets it again.
    expect(controller.setSubtitleBurnIn(true)).toBe(true);
    expect(controller.getSnapshot().subtitleBurnError).toBeNull();
    await settles(() => controller.getSnapshot().subtitleBurnError !== null);
    expect(controller.getSnapshot().subtitleId).toBe("e5");
    expect(controller.getSnapshot().subtitleBurnIn).toBe(false);
    expect(controller.getSnapshot().subtitleBurnError).toBe(
      "Couldn’t burn subtitles into the video",
    );

    // Selecting another track clears subtitleBurnError.
    controller.selectSubtitle("e6");
    expect(controller.getSnapshot().subtitleBurnError).toBeNull();
    controller.selectSubtitle("e5");

    // Succeed in burning in e5, then refuse manual unburn.
    expect(controller.setSubtitleBurnIn(true)).toBe(true);
    await settles(() => urls.length === 2);
    expect(controller.getSnapshot().subtitleBurnIn).toBe(true);
    expect(controller.getSnapshot().subtitleBurnError).toBeNull();

    expect(controller.setSubtitleBurnIn(false)).toBe(true);
    await settles(() => controller.getSnapshot().subtitleBurnError !== null);
    expect(controller.getSnapshot().subtitleId).toBe("e5");
    expect(controller.getSnapshot().subtitleBurnIn).toBe(true);
    expect(controller.getSnapshot().subtitleBurnError).toBe(
      "Couldn’t switch back to player subtitles",
    );

    controller.dispose();
  });

  it("drops manual burn-in back to client-rendered subtitles during recovery without unselecting the track", async () => {
    const service = await mediaService((base) => [
      { stream: mixedSubtitleStream(base, "init", { audioStreamIndex: 1 }) },
      {
        stream: mixedSubtitleStream(base, "burned", {
          audioStreamIndex: 1,
          burnedInSubtitle: "e5",
        }),
      },
      { refused: new TranscodeCapacityReached({ limit: 2 }) },
      { stream: mixedSubtitleStream(base, "recovered", { audioStreamIndex: 1 }) },
    ]);

    const { controller, urls } = playing(service.base, "1080p");

    await settles(() => urls.length === 1);
    controller.selectSubtitle("e5");
    expect(controller.setSubtitleBurnIn(true)).toBe(true);
    await settles(() => urls.length === 2);
    expect(controller.getSnapshot().subtitleBurnIn).toBe(true);

    // Retry runs a non-revertable negotiation; capacity refusal triggers #dropChoices().
    controller.retry();
    await settles(() => urls.length === 3);

    expect(service.negotiations[2]?.burnInSubtitle).toBe("e5");
    expect(service.negotiations[3]?.burnInSubtitle).toBeUndefined();
    expect(controller.getSnapshot().subtitleId).toBe("e5");
    expect(controller.getSnapshot().subtitleBurnIn).toBe(false);
    expect(controller.getSnapshot().subtitleBurnError).toBeNull();

    controller.dispose();
  });

  it("keeps explicit quality and reverts audio when an overlapping audio switch hits capacity", async () => {
    const answered = Promise.withResolvers<void>();

    const service = await mediaService((base) => [
      { stream: mixedSubtitleStream(base, "init", { audioStreamIndex: 1 }) },
      {
        stream: mixedSubtitleStream(base, "burned", {
          audioStreamIndex: 1,
          burnedInSubtitle: "e5",
        }),
        gate: answered.promise,
      },
      { refused: new TranscodeCapacityReached({ limit: 2 }) },
    ]);

    const { controller, urls } = playing(service.base, "1080p");

    await settles(() => urls.length === 1);
    controller.selectSubtitle("e5");
    expect(controller.setSubtitleBurnIn(true)).toBe(true);
    controller.selectAudio(2);
    await settles(() => service.negotiations.length === 3);
    // The audio switch is refused while the burn-in is still in flight.
    await settles(() => controller.getSnapshot().audioStreamIndex === 1);
    answered.resolve();
    await shortly();

    expect(controller.getSnapshot()).toMatchObject({
      audioStreamIndex: 1,
      quality: "1080p",
      subtitleId: "e5",
      subtitleBurnIn: false,
    });

    controller.dispose();
  });

  it("does not surface an unburn error when rapidly toggling burn-in on then off and the off request is refused", async () => {
    const answered = Promise.withResolvers<void>();

    const service = await mediaService((base) => [
      { stream: mixedSubtitleStream(base, "init") },
      {
        stream: mixedSubtitleStream(base, "burned", { burnedInSubtitle: "e5" }),
        gate: answered.promise,
      },
      { refused: new TranscodeCapacityReached({ limit: 2 }) },
    ]);

    const { controller, urls } = playing(service.base, "1080p");

    await settles(() => urls.length === 1);
    controller.selectSubtitle("e5");

    expect(controller.setSubtitleBurnIn(true)).toBe(true);
    expect(controller.setSubtitleBurnIn(false)).toBe(true);
    await settles(() => service.negotiations.length === 3);
    await shortly();
    answered.resolve();

    expect(controller.getSnapshot()).toMatchObject({
      subtitleId: "e5",
      subtitleBurnIn: false,
      subtitleBurnError: null,
    });

    controller.dispose();
  });

  it("restores saved subtitle delay when a track switch from a burned-in subtitle is refused", async () => {
    const service = await mediaService((base) => [
      { stream: mixedSubtitleStream(base, "init") },
      { stream: mixedSubtitleStream(base, "burned", { burnedInSubtitle: "e5" }) },
      { refused: new TranscodeCapacityReached({ limit: 2 }) },
      { stream: mixedSubtitleStream(base, "unburned") },
    ]);

    const { controller, urls } = playing(service.base, "1080p");

    await settles(() => urls.length === 1);
    controller.selectSubtitle("e5");
    expect(controller.setSubtitleDelay(1_200)).toBe(true);
    expect(controller.getSnapshot().subtitleDelayMs).toBe(1_200);

    expect(controller.setSubtitleBurnIn(true)).toBe(true);
    await settles(() => urls.length === 2);
    expect(controller.getSnapshot().subtitleDelayMs).toBe(0);

    // Switching to another text track fails even if delay is edited on the prospective track first.
    controller.selectSubtitle("e6");
    expect(controller.setSubtitleDelay(400)).toBe(true);
    await settles(() => service.negotiations.length === 3);
    await shortly();
    expect(controller.getSnapshot().subtitleId).toBe("e5");
    expect(controller.getSnapshot().subtitleBurnIn).toBe(true);

    // Unburning e5 restores the preserved 1200 ms delay.
    expect(controller.setSubtitleBurnIn(false)).toBe(true);
    await settles(() => urls.length === 3);
    expect(controller.getSnapshot().subtitleBurnIn).toBe(false);
    expect(controller.getSnapshot().subtitleDelayMs).toBe(1_200);

    controller.dispose();
  });

  it("preserves playback position across rapid paused burn-in and unburn even after HAVE_METADATA arrives at currentTime 0", async () => {
    const service = await mediaService((base) => [
      { stream: mixedSubtitleStream(base, "init") },
      {
        stream: {
          ...mixedSubtitleStream(base, "burned", { burnedInSubtitle: "e5" }),
          startSeconds: 72,
        },
      },
      { stream: { ...mixedSubtitleStream(base, "unburned"), startSeconds: 72 } },
    ]);

    const element = new TestElement();
    const urls: Array<string> = [];

    const streams: StreamAttacher = {
      preload: () => undefined,
      attach: (stream) => {
        urls.push(stream.url);

        if (urls.length === 2) {
          element.currentTime = 0;
          element.readyState = 1;
        }

        return Promise.resolve({
          engine: "hls.js",
          reloadPlaylist: () => Promise.resolve(),
          waitingOnService: () => false,
          detach: () => undefined,
        });
      },
    };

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

    void controller.start();
    await settles(() => urls.length === 1);

    controller.player.pause();
    element.currentTime = 72;
    controller.selectSubtitle("e5");

    expect(controller.setSubtitleBurnIn(true)).toBe(true);
    await settles(() => urls.length === 2);

    // Element reached HAVE_METADATA at 0 before hls.js seeked; unburning still negotiates at 72s.
    expect(controller.setSubtitleBurnIn(false)).toBe(true);
    await settles(() => urls.length === 3);

    expect(service.negotiations.map((request) => request.startSeconds)).toEqual([0, 72, 72]);
    expect(element.paused).toBe(true);

    controller.dispose();
  });
});

describe("PlaybackController viewer action diagnostics", () => {
  it("records one action per viewer choice and none for initial setup, preferences, or automatic resets", async () => {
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
        language: "fra",
        title: "French",
        default: false,
        bitRate: null,
      },
    ];

    const subtitles = [
      {
        id: "e5",
        source: "embedded" as const,
        codec: "subrip",
        kind: "text" as const,
        language: "eng",
        forced: false,
        default: false,
        hearingImpaired: false,
        url: "http://127.0.0.1/sub-e5.vtt",
      },
      {
        id: "xabcdef012345",
        source: "sidecar" as const,
        codec: "vtt",
        kind: "text" as const,
        language: "deu",
        forced: false,
        default: false,
        hearingImpaired: false,
        url: "http://127.0.0.1/sub-x.vtt",
      },
    ];

    const service = await mediaService((base) =>
      Array.from({ length: 10 }, (_, index) => ({
        stream: {
          ...hls(base, `web-${String(index)}`, 1080),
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
    const element = new TestElement();
    const attacher = recordingAttacher(element);

    const startWithTracks: CoreStart = {
      ...coreStart,
      file: {
        ...coreStart.file,
        probe: { ...coreStart.file.probe, audio: audioTracks },
      },
    };

    const controller = new PlaybackController(
      {
        play: {
          start: () => Promise.resolve(startWithTracks),
          report: () => Promise.resolve({ applied: true, watched: false }),
        },
        mediaBaseUrl: service.base,
        sendDiagnostics: (request) => {
          batches.push(request);

          return Promise.resolve();
        },
      },
      element,
      capabilities,
      attacher,
      {
        titleId,
        episodeId: null,
        fileId: null,
        start: StartChoice.Beginning(),
        quality: "1080p",
        session: () => false,
        preferences: { audioLanguage: "eng", subtitleLanguage: "eng" },
      },
    );

    void controller.start();
    await settles(() => attacher.urls.length === 1);
    element.currentTime = 90;

    // Initial preferred audio/subtitle and unchanged choices must not log viewer actions.
    expect(controller.getSnapshot().subtitleId).toBe("e5");
    controller.selectQuality("1080p");
    controller.selectAudio(1);
    controller.selectSubtitle("e5");
    // Automatic speed reset (e.g. joining Watch Together or casting) must not log.
    controller.setPlaybackRate(1, { record: false });
    // Losing the track in use must not log.
    controller.updateSubtitle({ fileId: coreStart.file.id, remove: "e5" });
    expect(controller.getSnapshot().subtitleId).toBeNull();

    // Viewer actions:
    controller.selectQuality("original");
    await settles(() => attacher.urls.length === 2);

    controller.selectAudio(2);
    await settles(() => attacher.urls.length === 3);

    controller.selectSubtitle("xabcdef012345");
    expect(controller.setSubtitleDelay(-500)).toBe(true);
    expect(controller.setSubtitleBurnIn(true)).toBe(true);
    await settles(() => attacher.urls.length === 4);

    controller.selectSubtitle(null);
    await settles(() => attacher.urls.length === 5);

    controller.setPlaybackRate(1.5);
    // Automatic reset back to 1x must not log a second Speed action.
    controller.setPlaybackRate(1, { record: false });

    controller.resumeWithGesture();
    controller.retry();
    await settles(() => attacher.urls.length === 6);

    controller.dispose();
    await settles(() => batches.length > 0);

    expect(viewerActionsOf(batches).map((obs) => obs.action)).toStrictEqual([
      ViewerAction.cases.Quality.make({ choice: "original" }),
      ViewerAction.cases.AudioTrack.make({ streamIndex: 2, language: "fra" }),
      ViewerAction.cases.Subtitles.make({ track: { source: "sidecar", language: "deu" } }),
      ViewerAction.cases.SubtitleDelay.make({ delayMs: -500 }),
      ViewerAction.cases.SubtitleBurnIn.make({ on: true }),
      ViewerAction.cases.Subtitles.make({ track: null }),
      ViewerAction.cases.Speed.make({ rate: 1.5 }),
      ViewerAction.cases.Play.make({}),
      ViewerAction.cases.Retry.make({}),
    ]);
  });
});
