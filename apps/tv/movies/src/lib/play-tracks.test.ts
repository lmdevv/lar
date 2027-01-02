import { DEFAULT_PREFERENCES } from "@lar-media/movies-core/preferences";
import { describe, expect, it } from "vitest";

import { forNextEpisode, playedAfter, startingAudio, startingSubtitle } from "./play-tracks";
import type { PlayedTracks } from "./play-tracks";

const audioTrack = (index: number, language: string) => ({
  index,
  codec: "aac",
  profile: null,
  channels: 2,
  channelLayout: "stereo",
  bitRate: null,
  language,
  title: null,
  default: index === 1,
});

const subtitleTrack = (id: string, language: string) =>
  ({
    id,
    source: "embedded",
    codec: "subrip",
    kind: "text",
    language,
    forced: false,
    default: false,
    hearingImpaired: false,
  }) as const;

const audio = [audioTrack(1, "eng"), audioTrack(2, "spa")];

const subtitles = [subtitleTrack("e3", "eng"), subtitleTrack("e4", "spa")];

const spanish = { ...DEFAULT_PREFERENCES, audioLanguage: "es", subtitleLanguage: "es" };

describe("the tracks a video starts with", () => {
  it("are in the saved languages when nothing was played yet", () => {
    expect(startingAudio(spanish, audio, null)).toBe(2);
    expect(startingSubtitle(spanish, subtitles, null)).toBe("e4");
  });

  it("are the file's own audio and no subtitles when nothing is saved", () => {
    expect(startingAudio(DEFAULT_PREFERENCES, audio, null)).toBeNull();
    expect(startingSubtitle(DEFAULT_PREFERENCES, subtitles, null)).toBeNull();
  });

  it("are still in the saved languages when only quality and speed were kept before subtitles", () => {
    const carried: PlayedTracks = { tracks: null, quality: "720p", rate: 1.5 };

    expect(startingAudio(spanish, audio, carried)).toBe(2);
    expect(startingSubtitle(spanish, subtitles, carried)).toBe("e4");
  });

  it("are the ones it last played with, over the saved languages", () => {
    const played: PlayedTracks = {
      tracks: { audioStreamIndex: 1, subtitleId: "e3" },
      quality: "auto",
      rate: 1,
    };

    expect(startingAudio(spanish, audio, played)).toBe(1);
    expect(startingSubtitle(spanish, subtitles, played)).toBe("e3");
    expect(
      startingSubtitle(spanish, subtitles, {
        ...played,
        tracks: { audioStreamIndex: 1, subtitleId: null },
      }),
    ).toBeNull();
  });

  it("are in the saved languages again once the file no longer has the last ones", () => {
    const played: PlayedTracks = {
      tracks: { audioStreamIndex: 7, subtitleId: "e9" },
      quality: "auto",
      rate: 1,
    };

    expect(startingAudio(spanish, audio, played)).toBe(2);
    expect(startingSubtitle(spanish, subtitles, played)).toBe("e4");
  });
});

describe("playedAfter", () => {
  const played: PlayedTracks = {
    tracks: { audioStreamIndex: 1, subtitleId: "e3" },
    quality: "1080p",
    rate: 1.25,
  };

  const ended = {
    audioStreamIndex: 2,
    subtitleId: null,
    quality: "720p" as const,
    rate: 1.5,
  };

  it("keeps tracks, quality, and speed once subtitles were chosen", () => {
    expect(playedAfter(played, ended, true)).toStrictEqual({
      tracks: { audioStreamIndex: 2, subtitleId: null },
      quality: "720p",
      rate: 1.5,
    });
  });

  it("keeps quality and speed even when the session ended before subtitles were chosen", () => {
    expect(playedAfter(played, ended, false)).toStrictEqual({
      tracks: { audioStreamIndex: 1, subtitleId: "e3" },
      quality: "720p",
      rate: 1.5,
    });
    expect(playedAfter(null, ended, false)).toStrictEqual({
      tracks: null,
      quality: "720p",
      rate: 1.5,
    });
  });
});

describe("forNextEpisode", () => {
  it("keeps quality, resets speed to 1×, and clears tracks back to saved preferences", () => {
    const played: PlayedTracks = {
      tracks: { audioStreamIndex: 1, subtitleId: "e3" },
      quality: "720p",
      rate: 2,
    };

    const next = forNextEpisode(played);

    expect(next).toStrictEqual({ tracks: null, quality: "720p", rate: 1 });
    expect(startingAudio(spanish, audio, next)).toBe(2);
    expect(startingSubtitle(spanish, subtitles, next)).toBe("e4");
  });

  it("stays null when nothing was carried", () => {
    expect(forNextEpisode(null)).toBeNull();
  });
});
