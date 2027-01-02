import { DEFAULT_PREFERENCES } from "@lar-media/movies-core/preferences";
import type { TransportMenu } from "expo-video";
import { describe, expect, it } from "vitest";

import {
  pickTrack,
  playedAfter,
  startingAudio,
  startingSubtitle,
  transportMenus,
} from "./play-tracks";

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

describe("the tracks a film starts with", () => {
  it("are in the saved languages", () => {
    expect(startingAudio(spanish, audio, null)).toBe(2);
    expect(startingSubtitle(spanish, subtitles, null)).toBe("e4");
  });

  it("are the file's own audio and no subtitles when nothing is saved", () => {
    expect(startingAudio(DEFAULT_PREFERENCES, audio, null)).toBeNull();
    expect(startingSubtitle(DEFAULT_PREFERENCES, subtitles, null)).toBeNull();
  });

  it("are the ones it last played with, over the saved languages", () => {
    const played = { audioStreamIndex: 1, subtitleId: "e3" };

    expect(startingAudio(spanish, audio, played)).toBe(1);
    expect(startingSubtitle(spanish, subtitles, played)).toBe("e3");
    expect(startingSubtitle(spanish, subtitles, { ...played, subtitleId: null })).toBeNull();
  });

  it("are in the saved languages again once the file no longer has the last ones", () => {
    const played = { audioStreamIndex: 7, subtitleId: "e9" };

    expect(startingAudio(spanish, audio, played)).toBe(2);
    expect(startingSubtitle(spanish, subtitles, played)).toBe("e4");
  });
});

describe("playedAfter", () => {
  const played = { audioStreamIndex: 1, subtitleId: "e3" };
  const ended = { audioStreamIndex: 2, subtitleId: null };

  it("keeps what the ended session played with", () => {
    expect(playedAfter(played, ended, true)).toStrictEqual(ended);
  });

  it("keeps the session before when this one ended too early to choose subtitles", () => {
    expect(playedAfter(played, ended, false)).toBe(played);
    expect(playedAfter(null, ended, false)).toBeNull();
  });
});

const titles = (menu: TransportMenu | undefined) => menu?.items.map((item) => item.title);

const selected = (menu: TransportMenu | undefined) =>
  menu?.items.filter((item) => item.selected).map((item) => item.title);

describe("transportMenus", () => {
  it("lists the subtitles after Off, and the audio, with what plays now selected", () => {
    const [subtitleMenu, audioMenu, ...rest] = transportMenus({
      audio,
      audioStreamIndex: 2,
      subtitles,
      subtitleId: "e3",
    });

    expect(rest).toHaveLength(0);
    expect(subtitleMenu?.title).toBe("Subtitles");
    expect(titles(subtitleMenu)).toStrictEqual(["Off", "English", "Español"]);
    expect(selected(subtitleMenu)).toStrictEqual(["English"]);
    expect(audioMenu?.title).toBe("Audio track");
    expect(titles(audioMenu)).toStrictEqual(["English · Stereo", "Español · Stereo"]);
    expect(selected(audioMenu)).toStrictEqual(["Español · Stereo"]);
  });

  it("selects Off while subtitles are off", () => {
    const [menu] = transportMenus({ audio, audioStreamIndex: 1, subtitles, subtitleId: null });

    expect(selected(menu)).toStrictEqual(["Off"]);
  });

  it("leaves out a menu with nothing to choose", () => {
    expect(
      transportMenus({
        audio: [audioTrack(1, "eng")],
        audioStreamIndex: 1,
        subtitles: [],
        subtitleId: null,
      }),
    ).toStrictEqual([]);
  });
});

/** What the player is asked when the viewer picks the item titled `title`. */
const askedFor = (title: string) => {
  const asked: Array<string | number | null> = [];

  const player = {
    selectAudio: (index: number) => asked.push(index),
    selectSubtitle: (id: string | null) => asked.push(id),
  };

  for (const menu of transportMenus({ audio, audioStreamIndex: 1, subtitles, subtitleId: null })) {
    for (const item of menu.items) {
      if (item.title === title) pickTrack({ menuId: menu.id, itemId: item.id }, player);
    }
  }

  return asked;
};

describe("pickTrack", () => {
  it("asks the player for the track, or for none", () => {
    expect(askedFor("Español")).toStrictEqual(["e4"]);
    expect(askedFor("Off")).toStrictEqual([null]);
    expect(askedFor("Español · Stereo")).toStrictEqual([2]);
  });
});
