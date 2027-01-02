import { EpisodeId } from "@lar-media/contracts/ids";
import { asEpisodeId } from "@lar-media/movies-core/catalog";
import { describe, expect, it } from "vitest";

import {
  atEpisodeEnd,
  countdownLeftMs,
  countdownStart,
  isRemoteInput,
  nextEpisodeOffer,
  nextEpisodeParams,
  playingEpisodeId,
} from "./next-episode";

/** The time left on a countdown that began at 2990 seconds. */
const left = (positionSeconds: number, sinceEndMs = 0, rate = 1): number =>
  countdownLeftMs({ startSeconds: 2990, positionSeconds, rate, sinceEndMs });

describe("Apple TV episode playback", () => {
  const media = {
    positionSeconds: 2970,
    durationSeconds: 3000,
    playing: true,
    ended: false,
  };

  const options = { autoplay: true, available: true, dismissed: false, sleepHoldsAutoplay: false };

  it("follows only the playing episode, excluding movies and extras", () => {
    const id = EpisodeId.make("episode-2");

    expect(playingEpisodeId(undefined, undefined)).toBeNull();
    expect(playingEpisodeId(null, undefined)).toBeNull();
    expect(playingEpisodeId(id, "Trailer")).toBeNull();
    expect(playingEpisodeId(id, undefined)).toBe(id);
  });

  it("counts down while playing, stops on pause or rewind, and counts at the end", () => {
    expect(nextEpisodeOffer(media, options)).toBe("countdown");
    expect(nextEpisodeOffer({ ...media, playing: false }, options)).toBe("hidden");
    expect(nextEpisodeOffer({ ...media, positionSeconds: 2969 }, options)).toBe("hidden");
    expect(nextEpisodeOffer({ ...media, playing: false, ended: true }, options)).toBe("countdown");
  });

  it("goes on with a countdown that AVPlayer's stop for the end closed", () => {
    const closed = { startSeconds: 2994, closedSeconds: 2999.6 };

    expect(countdownStart({ positionSeconds: 3000, ended: true }, closed)).toBe(2994);
    // The viewer paused and played on, or moved to the end.
    expect(countdownStart({ positionSeconds: 2999.6, ended: false }, closed)).toBe(2999.6);
    expect(
      countdownStart({ positionSeconds: 3000, ended: true }, { ...closed, closedSeconds: 2996 }),
    ).toBe(3000);
    expect(countdownStart({ positionSeconds: 3000, ended: true }, null)).toBe(3000);
  });

  it("closes for a pause in the last second too", () => {
    expect(nextEpisodeOffer({ ...media, playing: false, positionSeconds: 2999.5 }, options)).toBe(
      "hidden",
    );
  });

  it("offers the next episode at the end of a file of unknown length", () => {
    const unknown = { ...media, durationSeconds: 0 };

    expect(nextEpisodeOffer(unknown, options)).toBe("hidden");
    expect(nextEpisodeOffer({ ...unknown, playing: false, ended: true }, options)).toBe(
      "countdown",
    );
  });

  it("counts down with the video, and with the clock once it has ended", () => {
    expect(left(2990)).toBe(10_000);
    expect(left(2994)).toBe(6000);
    // A new stream plays the last two seconds again.
    expect(left(2992)).toBe(8000);
    expect(left(2980)).toBe(10_000);
    expect(left(3000)).toBe(0);
    // Credits shorter than the countdown.
    expect(left(2994, 2000)).toBe(4000);
  });

  it("counts viewer seconds at 2× instead of halving the countdown", () => {
    // 4 video seconds at 2× is 2 viewer seconds.
    expect(left(2994, 0, 2)).toBe(8000);
    // 10 video seconds at 2× reaches the end with 5 viewer seconds left, then wall clock finishes it.
    expect(left(3000, 0, 2)).toBe(5000);
    expect(left(3000, 5000, 2)).toBe(0);
    // 2 video seconds at 0.5× is 4 viewer seconds.
    expect(left(2992, 0, 0.5)).toBe(6000);
  });

  it("offers a manual jump before a scene and waits for final credits to count down", () => {
    const early = {
      kind: "credits",
      startMs: 2_700_000,
      endMs: 2_820_000,
      final: false,
      confidence: 0.95,
      source: "chapter",
    } as const;

    const final = { ...early, startMs: 2_900_000, endMs: 3_000_000, final: true };
    const timeline = { ...media, segments: [early, final] };

    expect(nextEpisodeOffer({ ...timeline, positionSeconds: 2700 }, options)).toBe("manual");
    expect(nextEpisodeOffer({ ...timeline, positionSeconds: 2820 }, options)).toBe("hidden");
    expect(nextEpisodeOffer({ ...timeline, positionSeconds: 2900 }, options)).toBe("countdown");
    expect(nextEpisodeOffer({ ...timeline, playing: false }, options)).toBe("hidden");
  });

  it("brings a dismissed offer back at the end, without a countdown", () => {
    const dismissed = { ...options, dismissed: true };
    const end = { ...media, playing: false, ended: true };

    expect(nextEpisodeOffer(media, dismissed)).toBe("hidden");
    expect(nextEpisodeOffer(end, dismissed)).toBe("manual");
    expect(nextEpisodeOffer(end, { ...dismissed, available: false })).toBe("hidden");
  });

  it("treats the offer as dismissed while a sleep timer holds autoplay", () => {
    const held = { ...options, sleepHoldsAutoplay: true };
    const end = { ...media, playing: false, ended: true };

    expect(nextEpisodeOffer(media, held)).toBe("hidden");
    expect(nextEpisodeOffer(end, held)).toBe("manual");
    expect(nextEpisodeOffer(end, { ...held, available: false })).toBe("hidden");
  });

  it("counts an episode a sleep timer paused in its last second as over", () => {
    const last = { ended: false, positionSeconds: 2999.4, durationSeconds: 3000 };

    expect(atEpisodeEnd({ ...last, slept: true })).toBe(true);
    expect(atEpisodeEnd({ ...last, slept: false })).toBe(false);
    expect(atEpisodeEnd({ ...last, positionSeconds: 2990, slept: true })).toBe(false);
    expect(atEpisodeEnd({ ...last, durationSeconds: 0, slept: true })).toBe(false);
    expect(atEpisodeEnd({ ...last, ended: true, slept: false })).toBe(true);
  });

  it("respects missing episodes and the autoplay setting through the end", () => {
    for (const state of [media, { ...media, playing: false, ended: true }]) {
      expect(nextEpisodeOffer(state, { ...options, available: false })).toBe("hidden");
      expect(nextEpisodeOffer(state, { ...options, autoplay: false })).toBe("manual");
    }
  });

  it("counts remote presses, including long presses, but ignores automatic focus changes", () => {
    for (const event of ["playPause", "select", "menu", "left", "longRight", "up", "down"]) {
      expect(isRemoteInput(event)).toBe(true);
    }

    expect(isRemoteInput("focus")).toBe(false);
    expect(isRemoteInput("blur")).toBe(false);
  });

  it("clears file and start overrides when router params merge on the same show", () => {
    const current = { titleId: "show", episodeId: "ep1", mediaFileId: "file", fromStart: "1" };

    expect({ ...current, ...nextEpisodeParams(asEpisodeId("ep2")) }).toStrictEqual({
      titleId: "show",
      episodeId: "ep2",
      mediaFileId: undefined,
      fromStart: undefined,
    });
  });
});
