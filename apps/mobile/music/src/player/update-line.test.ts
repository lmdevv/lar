import { Forbidden } from "@lar-media/contracts/errors";
import { describeFailure } from "@lar-media/mobile-core/failure";
import { memoryListens } from "@lar-media/player/listen-store";
import { PlaybackController } from "@lar-media/player/playback-controller";
import type { MusicCommands, QueueState } from "@lar-media/player/playback-controller";
import { ticketSources } from "@lar-media/player/source-resolver";
import type { PlayStart } from "@lar-media/player/source-resolver";
import { TransportError } from "@lar-media/sdk/effect";
import type { CallError } from "@lar-media/sdk/effect";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Track } from "@lar-media/music-core/models";
import { trackOf } from "@lar-media/music-core/test-fixtures";
import {
  followRelease,
  GENERIC_LINE,
  stopFollowing,
  unreadableAnswer,
  UPDATE_LINE,
} from "@/lib/test-release";

import { instantEngine } from "@lar-media/music-core/player/test-engine";

const song = trackOf("Safe from Harm");

const queue: QueueState<Track> = {
  entries: [{ itemId: "a", autoplay: false, track: song }],
  complete: true,
  current: "a",
  shuffle: false,
  repeat: "off",
  autoplay: false,
};

const stops: Array<() => void> = [];

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  stopFollowing();
});

const started = async (): Promise<PlayStart> => ({
  playbackId: "p",
  startedAt: 0,
  ticket: "ticket",
  expiresAt: Date.now() + 60_000,
});

/**
 * The provider's player, describing failures as the provider does: `start` answers each song's
 * start, and `play` each queue command.
 */
const player = ({
  start = started,
  play = async () => ({ current: "a" }),
}: {
  readonly start?: () => Promise<PlayStart>;
  readonly play?: MusicCommands["play"];
}) => {
  const commands: MusicCommands = {
    play,
    track: async () => song,
    jump: async () => {},
    report: async () => {},
    end: async () => {},
    serverTime: async () => 0,
  };

  const controller = new PlaybackController(
    commands,
    ticketSources(start, {
      now: Date.now,
      baseUrl: "http://127.0.0.1:9",
      describe: describeFailure,
    }),
    { mse: null, create: () => instantEngine([]) },
    {
      canPlay: () => true,
      now: Date.now,
      monotonicNow: () => 0,
      settings: { quality: "high", volume: 1, gapless: true },
      saveQuality: () => {},
      saveVolume: () => {},
      nowPlaying: { setHandlers: () => {}, show: () => {}, commanded: () => {} },
      resume: { load: () => null, save: () => {} },
      listens: memoryListens(),
      utcOffsetMinutes: () => 0,
      describe: describeFailure,
      reports: { report: () => undefined },
    },
  );

  stops.push(controller.start());

  return controller;
};

/** The player's line once the queue's song fails to start with `failure`. */
const lineWhenStartFails = async (failure: CallError): Promise<string | null> => {
  const controller = player({ start: () => Promise.reject(failure) });

  controller.sync(queue);
  await controller.togglePlay();
  await vi.waitFor(() => expect(controller.getSnapshot().error).not.toBeNull());

  return controller.getSnapshot().error;
};

/** The player's line once a queue command fails with `failure`. */
const lineWhenQueueFails = async (failure: CallError): Promise<string | null> => {
  const controller = player({ play: () => Promise.reject(failure) });

  await controller.playTracks([song.id]);
  await vi.waitFor(() => expect(controller.getSnapshot().error).not.toBeNull());

  return controller.getSnapshot().error;
};

describe("the player's line for a failure", () => {
  it("asks to update the app when a start or a queue answer can't be read and the server is newer", async () => {
    await followRelease("0.10.0");

    await expect(lineWhenStartFails(unreadableAnswer("music.play.start"))).resolves.toBe(
      UPDATE_LINE,
    );
    await expect(lineWhenQueueFails(unreadableAnswer("music.queue.play"))).resolves.toBe(
      UPDATE_LINE,
    );
  });

  it("keeps the generic line for an answer it can't read when the releases match", async () => {
    await followRelease("0.9.0");

    await expect(lineWhenStartFails(unreadableAnswer("music.play.start"))).resolves.toBe(
      GENERIC_LINE,
    );
    await expect(lineWhenQueueFails(unreadableAnswer("music.queue.play"))).resolves.toBe(
      GENERIC_LINE,
    );
  });

  it("keeps its line for any other failure", async () => {
    await followRelease("0.10.0");

    const dropped = new TransportError({
      operation: "music.play.start",
      message: "socket closed",
      cause: null,
    });

    await expect(lineWhenStartFails(dropped)).resolves.toBe(
      "Can't reach the server. Check the connection and try again.",
    );
    await expect(
      lineWhenQueueFails(new Forbidden({ message: "You can't play this library." })),
    ).resolves.toBe("You can't play this library.");
  });
});
