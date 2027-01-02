import type { NegotiateResponse } from "@lar-media/contracts/media-playback";
import { SLEEP_TIMER_OFF, SleepTimer } from "@lar-media/contracts/sleep-timer";
import type { SleepChoice } from "@lar-media/contracts/sleep-timer";
import { BitsPerSecond, EpochMillis } from "@lar-media/contracts/units";
import type { QualityChoice } from "@lar-media/movies-core/player/quality";
import { describe, expect, it } from "vitest";

import { playerControls } from "./player-controls";
import type { PlayerControl, PlayerControlsInput } from "./player-controls";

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

const autoStream: Pick<NegotiateResponse, "video" | "connection"> = {
  video: { codec: "h264", width: 1920, height: 1080, dynamicRange: "sdr" },
  connection: { limit: BitsPerSecond.make(7_800_000) },
};

const STOP_AT = EpochMillis.make(1_760_000_000_000);

const noop = () => undefined;

const baseInput = (overrides: Partial<PlayerControlsInput> = {}): PlayerControlsInput => ({
  audio,
  audioStreamIndex: 2,
  subtitles,
  subtitleId: "e3",
  quality: "auto",
  stream: autoStream,
  rate: 1,
  sleepTimer: SLEEP_TIMER_OFF,
  sleepChoice: null,
  episodeSleepKey: null,
  onSubtitle: noop,
  onAudio: noop,
  onQuality: noop,
  onRate: noop,
  onSleep: noop,
  onCancelSleep: noop,
  onNextEpisode: null,
  formatStopTime: (epochMs) => (epochMs === STOP_AT ? "11:42 PM" : "another time"),
  ...overrides,
});

const byId = (controls: ReadonlyArray<PlayerControl>, id: string): PlayerControl | undefined =>
  controls.find((control) => control.menu.id === id);

const itemTitles = (control: PlayerControl | undefined) =>
  control?.menu.items.map((item) => item.title) ?? null;

const selectedTitles = (control: PlayerControl | undefined) =>
  control?.menu.items.filter((item) => item.selected).map((item) => item.title) ?? null;

describe("playerControls", () => {
  it("orders controls and checks current rows for a film", () => {
    const controls = playerControls(baseInput());

    expect(controls.map((control) => control.menu.title)).toStrictEqual([
      "Subtitles",
      "Audio track",
      "Quality",
      "Speed",
      "Sleep timer",
    ]);

    expect(itemTitles(byId(controls, "subtitles"))).toStrictEqual(["Off", "English", "Español"]);
    expect(selectedTitles(byId(controls, "subtitles"))).toStrictEqual(["English"]);

    expect(itemTitles(byId(controls, "audio"))).toStrictEqual([
      "English · Stereo",
      "Español · Stereo",
    ]);
    expect(selectedTitles(byId(controls, "audio"))).toStrictEqual(["Español · Stereo"]);

    expect(itemTitles(byId(controls, "quality"))).toStrictEqual([
      "Auto · 1080p",
      "1080p · 8 Mbps",
      "720p · 4 Mbps",
      "480p · 2 Mbps",
    ]);
    expect(selectedTitles(byId(controls, "quality"))).toStrictEqual(["Auto · 1080p"]);

    expect(itemTitles(byId(controls, "speed"))).toStrictEqual([
      "0.5×",
      "0.75×",
      "1×",
      "1.25×",
      "1.5×",
      "2×",
    ]);
    expect(selectedTitles(byId(controls, "speed"))).toStrictEqual(["1×"]);

    const sleep = byId(controls, "sleepTimer");

    expect(sleep?.menu.icon).toBe("moon");
    expect(itemTitles(sleep)).toStrictEqual([
      "Off",
      "15 minutes",
      "30 minutes",
      "45 minutes",
      "1 hour",
      "1.5 hours",
      "2 hours",
    ]);
    expect(selectedTitles(sleep)).toStrictEqual(["Off"]);
    expect(byId(controls, "nextEpisode")).toBeUndefined();
  });

  it("adds End of this episode and a Next episode plain button for an episode with a next one", () => {
    const controls = playerControls(
      baseInput({
        subtitleId: null,
        quality: "720p",
        rate: 1.5,
        episodeSleepKey: "show:ep1",
        sleepTimer: SleepTimer.ItemEnd({ itemKey: "show:ep1" }),
        sleepChoice: { kind: "itemEnd", itemKey: "show:ep1" },
        onNextEpisode: noop,
      }),
    );

    expect(controls.map((control) => control.menu.title)).toStrictEqual([
      "Subtitles",
      "Audio track",
      "Quality",
      "Speed",
      "Sleep timer",
      "Next episode",
    ]);

    expect(selectedTitles(byId(controls, "subtitles"))).toStrictEqual(["Off"]);
    // Plain Auto label when a fixed quality is chosen.
    expect(itemTitles(byId(controls, "quality"))).toStrictEqual([
      "Auto",
      "1080p · 8 Mbps",
      "720p · 4 Mbps",
      "480p · 2 Mbps",
    ]);
    expect(selectedTitles(byId(controls, "quality"))).toStrictEqual(["720p · 4 Mbps"]);
    expect(selectedTitles(byId(controls, "speed"))).toStrictEqual(["1.5×"]);

    const sleep = byId(controls, "sleepTimer");

    expect(sleep?.menu.title).toBe("Sleep timer");
    expect(sleep?.menu.icon).toBe("moon.fill");
    expect(itemTitles(sleep)?.at(-1)).toBe("End of this episode");
    expect(selectedTitles(sleep)).toStrictEqual(["End of this episode"]);

    const next = byId(controls, "nextEpisode");

    expect(next?.menu.items).toStrictEqual([]);
  });

  it("includes End of this episode but omits Next episode on the last episode", () => {
    const controls = playerControls(
      baseInput({
        episodeSleepKey: "show:ep10",
        onNextEpisode: null,
      }),
    );

    expect(controls.map((control) => control.menu.title)).toStrictEqual([
      "Subtitles",
      "Audio track",
      "Quality",
      "Speed",
      "Sleep timer",
    ]);
    expect(itemTitles(byId(controls, "sleepTimer"))?.at(-1)).toBe("End of this episode");
    expect(byId(controls, "nextEpisode")).toBeUndefined();
  });

  it("shows the stop time and filled moon while a timed sleep timer runs", () => {
    const controls = playerControls(
      baseInput({
        sleepTimer: SleepTimer.Counting({ endsAt: STOP_AT }),
        sleepChoice: { kind: "after", minutes: 90 },
      }),
    );

    const sleep = byId(controls, "sleepTimer");

    expect(sleep?.menu.title).toBe("Sleep timer, stops at 11:42 PM");
    expect(sleep?.menu.icon).toBe("moon.fill");
    expect(selectedTitles(sleep)).toStrictEqual(["1.5 hours"]);
  });

  it("keeps the stop time while the sound fades, and drops the timer once it paused", () => {
    const fading = byId(
      playerControls(
        baseInput({
          sleepTimer: SleepTimer.Fading({ pausesAt: STOP_AT }),
          sleepChoice: { kind: "after", minutes: 90 },
        }),
      ),
      "sleepTimer",
    );

    expect(fading?.menu.title).toBe("Sleep timer, stops at 11:42 PM");
    expect(selectedTitles(fading)).toStrictEqual(["1.5 hours"]);

    const slept = byId(
      playerControls(baseInput({ sleepTimer: SleepTimer.Slept({ heardPause: true }) })),
      "sleepTimer",
    );

    expect(slept?.menu.title).toBe("Sleep timer");
    expect(slept?.menu.icon).toBe("moon");
    expect(selectedTitles(slept)).toStrictEqual(["Off"]);
  });

  it("omits Subtitles and Audio track when there is nothing to choose", () => {
    const controls = playerControls(
      baseInput({
        audio: [audioTrack(1, "eng")],
        audioStreamIndex: 1,
        subtitles: [],
        subtitleId: null,
      }),
    );

    expect(controls.map((control) => control.menu.title)).toStrictEqual([
      "Quality",
      "Speed",
      "Sleep timer",
    ]);
  });

  it("routes every pick to its own callback", () => {
    const events: Array<unknown> = [];

    const controls = playerControls(
      baseInput({
        episodeSleepKey: "show:ep1",
        onSubtitle: (id) => events.push(["subtitle", id]),
        onAudio: (index) => events.push(["audio", index]),
        onQuality: (quality: QualityChoice) => events.push(["quality", quality]),
        onRate: (rate) => events.push(["rate", rate]),
        onSleep: (choice: SleepChoice) => events.push(["sleep", choice]),
        onCancelSleep: () => events.push(["sleepCancel"]),
        onNextEpisode: () => events.push(["next"]),
      }),
    );

    const pickByTitle = (controlId: string, title: string) => {
      const control = byId(controls, controlId);
      const item = control?.menu.items.find((candidate) => candidate.title === title);

      if (control === undefined || item === undefined) {
        throw new Error(`missing ${controlId}:${title}`);
      }

      control.pick(item.id);
    };

    pickByTitle("subtitles", "Español");
    pickByTitle("subtitles", "Off");
    pickByTitle("audio", "Español · Stereo");
    pickByTitle("quality", "720p · 4 Mbps");
    pickByTitle("speed", "2×");
    pickByTitle("sleepTimer", "1 hour");
    pickByTitle("sleepTimer", "End of this episode");
    pickByTitle("sleepTimer", "Off");
    byId(controls, "nextEpisode")?.pick(null);

    expect(events).toStrictEqual([
      ["subtitle", "e4"],
      ["subtitle", null],
      ["audio", 2],
      ["quality", "720p"],
      ["rate", 2],
      ["sleep", { kind: "after", minutes: 60 }],
      ["sleep", { kind: "itemEnd", itemKey: "show:ep1" }],
      ["sleepCancel"],
      ["next"],
    ]);
  });

  it("ignores unknown item ids without firing callbacks", () => {
    let called = 0;

    const hit = () => {
      called += 1;
    };

    const controls = playerControls(
      baseInput({
        episodeSleepKey: "show:ep1",
        onSubtitle: hit,
        onAudio: hit,
        onQuality: hit,
        onRate: hit,
        onSleep: hit,
        onCancelSleep: hit,
        onNextEpisode: hit,
      }),
    );

    byId(controls, "subtitles")?.pick(null);
    byId(controls, "audio")?.pick("999");
    byId(controls, "quality")?.pick("bogus");
    byId(controls, "speed")?.pick("3");
    byId(controls, "sleepTimer")?.pick("bogus");

    expect(called).toBe(0);
  });
});
