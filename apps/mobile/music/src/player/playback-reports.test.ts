import type { ClientDiagnosticsRequest } from "@lar-media/contracts/diagnostics";
import { PlayerObservation } from "@lar-media/contracts/diagnostics";
import { describeFailure } from "@lar-media/mobile-core/failure";
import { memoryListens } from "@lar-media/player/listen-store";
import { PlaybackController } from "@lar-media/player/playback-controller";
import type { MusicCommands, QueueState } from "@lar-media/player/playback-controller";
import { makePlaybackReporter } from "@lar-media/player/playback-reports";
import { ticketSources } from "@lar-media/player/source-resolver";
import { Redacted } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";

import { trackOf } from "@/lib/test-fixtures";

import { FakeOutput } from "./fake-output";
import { NativeEngine } from "./native-engine";

const MEDIA = "https://media.test";

const song = { ...trackOf("a"), durationMs: 240_000 };

const queue: QueueState = {
  entries: [{ itemId: "1", autoplay: false, track: song }],
  complete: true,
  current: "1",
  shuffle: false,
  repeat: "off",
  autoplay: false,
};

const stops: Array<() => void> = [];

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

/**
 * This phone's player over its native engine, which opens a fake AVPlayer for each stream, with
 * its reports going to a media service that records each batch.
 */
const phone = () => {
  const outputs: Array<FakeOutput> = [];
  const sent: Array<ClientDiagnosticsRequest> = [];
  const clock = { now: 1_000_000, monotonic: 0 };

  const engine = new NativeEngine((url) => {
    const output = new FakeOutput(url, `player-${outputs.length + 1}`);

    outputs.push(output);

    return output;
  });

  const reports = makePlaybackReporter({
    platform: "ios",
    now: () => clock.now,
    send: async (_base, request) => {
      sent.push(request);
    },
    schedule: () => () => undefined,
  });

  const commands: MusicCommands = {
    play: async () => ({ current: "1" }),
    track: async () => song,
    jump: async () => {},
    report: async () => {},
    end: async () => {},
    serverTime: async () => clock.now,
  };

  const sources = ticketSources(
    async () => ({
      playbackId: "p1",
      startedAt: clock.now,
      ticket: "t1",
      expiresAt: clock.now + 6 * 60 * 60 * 1000,
    }),
    { now: () => clock.now, baseUrl: MEDIA, describe: describeFailure },
  );

  const controller = new PlaybackController(
    commands,
    sources,
    { mse: null, create: () => engine },
    {
      canPlay: () => true,
      now: () => clock.now,
      monotonicNow: () => clock.monotonic,
      settings: { quality: "high", volume: 1, gapless: true },
      saveQuality: () => {},
      saveVolume: () => {},
      nowPlaying: { setHandlers: () => {}, show: () => {}, commanded: () => {} },
      resume: { load: () => null, save: () => {} },
      listens: memoryListens(),
      utcOffsetMinutes: () => 0,
      describe: describeFailure,
      reports,
    },
  );

  stops.push(controller.start());

  return { controller, outputs, sent, clock, reports };
};

describe("this phone's playback reports", () => {
  it("time a song's startup until AVPlayer plays, and name AVPlayer and iOS", async () => {
    const { controller, outputs, sent, clock, reports } = phone();

    await controller.playTracks(["a"], 0);
    controller.sync(queue);
    await vi.waitFor(() => expect(outputs).toHaveLength(1));
    clock.monotonic += 650;
    outputs[0]?.ready(false, song.durationMs);

    await vi.waitFor(() => expect(controller.getSnapshot().engineStatus).toBe("playing"));
    reports.flush();

    expect(sent.map((request) => request.platform)).toStrictEqual(["ios"]);
    expect(sent.map((request) => Redacted.value(request.token))).toStrictEqual(["t1"]);
    expect(sent.flatMap((request) => request.events.map((event) => event.observation))).toEqual([
      PlayerObservation.cases.Attached.make({ mode: "audio-transcode", engine: "avplayer" }),
      PlayerObservation.cases.StartupEnded.make({
        positionSeconds: 0,
        durationMs: 650,
        endedBy: "playing",
        stages: { negotiatedMs: 0 },
      }),
    ]);
  });

  it("report a stall only once AVPlayer waited long enough to notice, with its whole length", async () => {
    const { controller, outputs, sent, clock, reports } = phone();

    await controller.playTracks(["a"], 0);
    controller.sync(queue);
    await vi.waitFor(() => expect(outputs).toHaveLength(1));
    const output = outputs[0];

    if (output === undefined) throw new Error("No stream opened");
    output.ready(false, song.durationMs);
    await vi.waitFor(() => expect(controller.getSnapshot().engineStatus).toBe("playing"));
    output.advance(30_000);
    reports.flush();
    const before = sent.length;

    /** AVPlayer waits for data for `ms`, then plays on. */
    const waitFor = (ms: number): void => {
      output.loaded = false;
      output.tick();
      clock.monotonic += ms;
      output.loaded = true;
      output.tick();
    };

    waitFor(5);
    waitFor(1800);
    reports.flush();

    expect(
      sent.slice(before).flatMap((request) => request.events.map((event) => event.observation)),
    ).toEqual([
      PlayerObservation.cases.BufferingStarted.make({ positionSeconds: 30 }),
      PlayerObservation.cases.BufferingEnded.make({
        positionSeconds: 30,
        durationMs: 1800,
        endedBy: "playing",
      }),
    ]);
  });
});
