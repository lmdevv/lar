import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:http";

import {
  AppEventsRequest,
  ClientDiagnosticsRequest,
  ClientErrorReport,
  DeviceEventsRequest,
  PlayerObservation,
} from "@lar-media/contracts/diagnostics";
import { PlaybackSessionId } from "@lar-media/contracts/ids";
import { StartedPlayback } from "@lar-media/contracts/models/playback";
import { StreamId } from "@lar-media/contracts/media-playback";
import { Effect, Exit, Option, Predicate, Redacted, Schema, Scope } from "effect";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createMediaServer } from "./media-server";
import type { Playback } from "./playback";
import { reportDiagnostics } from "./player-diagnostics";
import { makeFakePlayer } from "./testing/fake-player";

interface Received {
  readonly path: string;
  readonly authorization: string | undefined;
  readonly body: string;
}

const received: Array<Received> = [];

/** How the server answers client errors and app events: accepted, or refused for its budget. */
const answer = { clientErrors: 204, appEvents: 204 };

let proxyLimited = false;

const server = createServer((request: IncomingMessage, response: ServerResponse) => {
  let body = "";

  request.on("data", (chunk: Buffer) => {
    body += chunk.toString("utf8");
  });

  request.on("end", () => {
    const path = request.url ?? "";

    received.push({ path, authorization: request.headers.authorization, body });

    if (path === "/api/client-errors" && proxyLimited) {
      response.writeHead(429, { "content-type": "text/html", "retry-after": "60" });
      response.end("<html>Too many requests</html>");

      return;
    }

    if (
      (path === "/api/client-errors" && answer.clientErrors === 429) ||
      (path === "/api/app-events" && answer.appEvents === 429)
    ) {
      response
        .writeHead(429, { "content-type": "application/json", "retry-after": "60" })
        .end(JSON.stringify({ code: "rate_limited", message: "Too many reports" }));

      return;
    }

    response.writeHead(204).end();
  });
});

let base = "";

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();

  if (address === null || Predicate.isString(address)) throw new Error("The server is not on TCP");

  base = `http://127.0.0.1:${String(address.port)}`;
});

afterAll(() => {
  server.close();
});

beforeEach(() => {
  received.length = 0;
  answer.clientErrors = 204;
  answer.appEvents = 204;
  proxyLimited = false;
});

const signedIn = () =>
  createMediaServer({ url: base, accessToken: () => Promise.resolve("jwt-1") });

const signedOut = () => createMediaServer({ url: base, accessToken: () => Promise.resolve(null) });

const decodeBatch = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.toCodecJson(ClientDiagnosticsRequest)),
);

const decodeReport = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.toCodecJson(ClientErrorReport)),
);

const context = {
  platform: "web",
  app: "movies",
  appVersion: "0.2.0",
  kind: "render",
  route: "/movies/watch/title-1",
} as const;

const playbackAt = (mediaBaseUrl: string): Playback => ({
  started: Schema.decodeSync(StartedPlayback)({
    sessionId: "playback-1",
    titleId: "title-1",
    episodeId: null,
    episode: null,
    file: {
      id: "file-1",
      titleId: "title-1",
      episodeId: null,
      versionName: null,
      sizeBytes: 1_000,
      probe: {
        container: "mkv",
        durationMs: 600_000,
        bitRate: null,
        video: [],
        audio: [],
        subtitles: [],
        chapters: [],
      },
      externalSubtitles: [],
      hdr: false,
      missing: false,
      trickplay: null,
    },
    token: "t1.ticket",
    tokenExpiresAt: 1_760_000_000_000,
    mediaBaseUrl,
    resumePositionMs: 0,
  }),
  stream: {
    mode: "remux",
    url: `${mediaBaseUrl}/media/hls/AAAAAAAAAAAAAAAAAAAAAA/1/index.m3u8?ticket=t1.ticket`,
    streamId: StreamId.make("AAAAAAAAAAAAAAAAAAAAAA"),
    generation: 1,
    startSeconds: 0,
    durationSeconds: 600,
    video: { codec: "h264", width: 1920, height: 1080, dynamicRange: "sdr" },
    subtitles: [],
    expiresAt: 1_760_000_000_000,
  },
});

describe("createMediaServer", () => {
  it("sends a player's events as the signed-in person, naming the playback by its ticket", async () => {
    const player = await Effect.runPromise(makeFakePlayer(0));
    const scope = Scope.makeUnsafe();
    const playback = playbackAt(base);

    const recorder = await Effect.runPromise(
      reportDiagnostics(player, {
        platform: "web",
        playback: () => Option.some(playback),
        bufferedAheadSeconds: () => 0,
        frames: () => Option.none(),
        send: signedIn().reportClientEvents,
      }).pipe(Scope.provide(scope)),
    );

    recorder.record(PlayerObservation.cases.Attached.make({ mode: "remux", engine: "hls.js" }));
    await Effect.runPromise(Scope.close(scope, Exit.void));

    expect(received.map((each) => [each.path, each.authorization])).toEqual([
      ["/api/playback/diagnostics", "Bearer jwt-1"],
    ]);

    const batch = decodeBatch(received[0]?.body ?? "");

    expect(Redacted.value(batch.token)).toBe("t1.ticket");
    expect(batch.events).toMatchObject([
      { streamId: "AAAAAAAAAAAAAAAAAAAAAA", observation: { _tag: "Attached" } },
    ]);
  });

  it("writes a caught error once per repeat window, as the signed-in person", async () => {
    const media = signedIn();

    await media.reportCaught(new Error("Boom"), context);
    await media.reportCaught(new Error("Boom"), context);
    await media.reportCaught(new Error("Another"), context);

    expect(received.map((each) => [each.path, each.authorization])).toEqual([
      ["/api/client-errors", "Bearer jwt-1"],
      ["/api/client-errors", "Bearer jwt-1"],
    ]);
    expect(received.map((each) => decodeReport(each.body).message)).toEqual(["Boom", "Another"]);
  });

  it("sends no caught error while signed out", async () => {
    await signedOut().reportCaught(new Error("Broke on the sign-in page"), context);

    expect(received).toEqual([]);
  });

  it("pauses caught errors after the server refuses one for its budget, and never rejects", async () => {
    const media = signedIn();

    answer.clientErrors = 429;
    await media.reportCaught(new Error("First"), context);
    answer.clientErrors = 204;
    await media.reportCaught(new Error("Second"), context);

    expect(received.map((each) => decodeReport(each.body).message)).toEqual(["First"]);
  });

  it("pauses caught errors after a proxy refuses one with HTML", async () => {
    const media = signedIn();

    proxyLimited = true;
    await media.reportCaught(new Error("First"), context);
    proxyLimited = false;
    await media.reportCaught(new Error("Second"), context);

    expect(received.map((each) => decodeReport(each.body).message)).toEqual(["First"]);
  });
});

const decodeAppEvents = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.toCodecJson(AppEventsRequest)),
);

const appEvents: AppEventsRequest = {
  platform: "ios",
  app: "music",
  release: "0.9.0",
  bundle: "embedded",
  development: false,
  events: [
    {
      ageMs: 12,
      event: {
        _tag: "ScreenOpened",
        screen: "artist",
        cache: "fetched",
        content: { readyMs: 90, readyHitched: false, atRestMs: 210, atRestHitched: false },
      },
    },
  ],
};

describe("app events", () => {
  it("sends a batch as the signed-in person and says it went out", async () => {
    expect(await signedIn().reportAppEvents(appEvents)).toBe("sent");

    expect(received.map((each) => [each.path, each.authorization])).toEqual([
      ["/api/app-events", "Bearer jwt-1"],
    ]);
    expect(decodeAppEvents(received[0]?.body)).toEqual(appEvents);
  });

  it("sends nothing while signed out, and says so", async () => {
    expect(await signedOut().reportAppEvents(appEvents)).toBe("signed-out");
    expect(received).toEqual([]);
  });

  it("rejects with RateLimited and its wait when the server refuses the batch", async () => {
    answer.appEvents = 429;

    await expect(signedIn().reportAppEvents(appEvents)).rejects.toMatchObject({
      _tag: "RateLimited",
      retryAfterSeconds: 60,
    });
  });
});

const decodeDeviceEvents = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.toCodecJson(DeviceEventsRequest)),
);

const deviceEvents: DeviceEventsRequest = {
  platform: "web",
  app: "music",
  events: [
    {
      ageMs: 40,
      playbackId: PlaybackSessionId.make("0f1e2d3c-4b5a-4968-8776-655443322110"),
      event: {
        _tag: "ConnectRequest",
        revision: 7,
        ask: "transport",
        outcome: "applied",
        lagMs: 320,
        heldMs: 4,
      },
    },
  ],
};

describe("device events", () => {
  it("sends a batch as the signed-in person, whose session names the device, that outlives its page", async () => {
    const sent = vi.spyOn(globalThis, "fetch");

    expect(await signedIn().reportDeviceEvents(deviceEvents)).toBe("sent");

    const inits = sent.mock.calls.map(([, init]) => init?.keepalive);

    sent.mockRestore();
    expect(inits).toStrictEqual([true]);
    expect(received.map((each) => [each.path, each.authorization])).toEqual([
      ["/api/device-events", "Bearer jwt-1"],
    ]);
    expect(decodeDeviceEvents(received[0]?.body)).toEqual(deviceEvents);
  });

  it("sends nothing while signed out, and says so", async () => {
    expect(await signedOut().reportDeviceEvents(deviceEvents)).toBe("signed-out");
    expect(received).toEqual([]);
  });
});
