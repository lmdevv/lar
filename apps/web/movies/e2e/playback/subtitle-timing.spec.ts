import { join } from "node:path";

import { devices, expect, test } from "@playwright/test";
import type { BrowserContext, Locator, Page } from "@playwright/test";

import { createLibrary, removeLibrary, titlesByName } from "../stack/libraries";
import type { LibraryId, TitleId } from "../stack/libraries";
import { buildMediaService, startMediaService } from "../stack/media-service";
import type { MediaService } from "../stack/media-service";
import {
  NO_STACK,
  createPerson,
  moviesPath,
  reachableStack,
  signIn,
  signInClient,
  signedInPage,
} from "../stack/people";
import type { Client } from "../stack/people";
import {
  HAVE_CURRENT_DATA,
  capture,
  encodeClip,
  expectPlayingPast,
  makeWorkspace,
  movieNfo,
  offline,
  removePath,
  revealControls,
  videoState,
  writeText,
} from "./playback-stack";
import { recordStreams } from "./negotiated-streams";
import type { NegotiatedStream } from "./negotiated-streams";

const stack = await reachableStack();

test.skip(stack === null, NO_STACK);

test.describe.configure({ mode: "serial" });

const SETUP_TIMEOUT_MS = 240_000;

const run = Date.now().toString(36);

const FILM = "Tide Clock";

const PICTURES = "Paper Kite";

const LONG_LINE = { text: "A line that stays a while.", start: 40, end: 48 } as const;

const ENGLISH = [
  { text: "Ten seconds.", start: 10, end: 12 },
  { text: "Thirty seconds.", start: 30, end: 32 },
  LONG_LINE,
] as const;

const srt = (
  cues: ReadonlyArray<{ readonly text: string; readonly start: number; readonly end: number }>,
) =>
  cues
    .map(
      (cue, index) =>
        `${String(index + 1)}\n00:00:${String(cue.start).padStart(2, "0")},000 --> 00:00:${String(cue.end).padStart(2, "0")},000\n${cue.text}\n`,
    )
    .join("\n");

const FRENCH = [{ text: "Dix secondes.", start: 10, end: 12 }] as const;

const STYLED = `[Script Info]
ScriptType: v4.00+
PlayResX: 1280
PlayResY: 720

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Title,Arial,54,&H00FFFF00,&H000000FF,&H00000000,&H00000000,1,0,0,0,100,100,0,0,1,3,0,7,0,0,0,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:55.00,Title,,0,0,0,,{\\pos(80,120)}Tide Clock
`;

const VOBSUB = join(
  import.meta.dirname,
  "..",
  "..",
  "..",
  "..",
  "media",
  "src",
  "testing",
  "fixtures",
  "vobsub.mkv",
);

const TRACKS = "Audio, subtitles, and quality";

let workspace = "";

let media: MediaService | undefined;

let owner: Client;

let libraryId: LibraryId | undefined;

let hostContext: BrowserContext;

let page: Page;

let streams: ReadonlyArray<NegotiatedStream> = [];

const titles = new Map<string, TitleId>();

test.beforeAll(async ({ browser }) => {
  if (stack === null) return;

  test.setTimeout(SETUP_TIMEOUT_MS);
  workspace = await makeWorkspace("media-web-subtitle-delay-");

  const films = join(workspace, "Films");
  const folder = (name: string): string => join(films, `${name} (2022)`);

  await Promise.all([
    encodeClip(join(folder(FILM), `${FILM} (2022).mp4`), {
      seconds: 60,
      video: "h264",
      size: "1280x720",
      audio: [{ codec: "aac", language: "eng" }],
    }),
    writeText(join(folder(FILM), `${FILM} (2022).en.srt`), srt(ENGLISH)),
    writeText(join(folder(FILM), `${FILM} (2022).fr.srt`), srt(FRENCH)),
    writeText(join(folder(FILM), `${FILM} (2022).es.ass`), STYLED),
    encodeClip(join(folder(PICTURES), `${PICTURES} (2022).mkv`), {
      seconds: 20,
      video: "h264",
      size: "1280x720",
      audio: [{ codec: "aac", language: "eng" }],
      subtitles: { file: VOBSUB, language: "eng" },
    }),
    ...[FILM, PICTURES].map((name) =>
      writeText(join(folder(name), "movie.nfo"), movieNfo(name, 2022)),
    ),
  ]);

  buildMediaService();
  media = await startMediaService(offline(stack), [workspace]);
  owner = await signInClient(stack, await createPerson(stack, "admin"));
  libraryId = await createLibrary(owner.platform, {
    name: `Subtitle delay films ${run}`,
    folders: [films],
  });

  for (const [name, id] of await titlesByName(owner.platform, libraryId)) titles.set(name, id);

  hostContext = await browser.newContext();
  page = await hostContext.newPage();
  streams = recordStreams(page);
  await signIn(page, owner.person);
});

test.afterAll(async () => {
  if (stack === null) return;

  await hostContext.close();
  await removeLibrary(owner.platform, libraryId);
  await owner.platform.dispose();
  await media?.stop();
  await removePath(workspace);
});

function titleId(name: string): TitleId {
  const id = titles.get(name);

  if (id === undefined) throw new Error(`${name} was not scanned`);

  return id;
}

const showing = async (target: Page) => {
  const trackState = await target.getByTestId("player-video").evaluate((element) => {
    if (!(element instanceof HTMLVideoElement)) return null;

    const activeTracks = Array.from(element.textTracks).filter((each) => each.mode !== "disabled");
    const track = activeTracks[0];

    if (track === undefined) return null;

    return {
      label: track.label,
      mode: track.mode,
      hiddenCount: activeTracks.filter((each) => each.mode === "hidden").length,
      showingCount: activeTracks.filter((each) => each.mode === "showing").length,
      starts: Array.from(track.cues ?? [], (cue) => Math.round(cue.startTime * 1000)),
    };
  });

  if (trackState === null) return null;

  const active = await target.getByTestId("subtitle-cue").allTextContents();

  return { ...trackState, active };
};

const englishStarts = (delayMs: number) => ENGLISH.map((cue) => cue.start * 1000 + delayMs);

interface Span {
  readonly top: number;
  readonly bottom: number;
}

/** Where the player's subtitle overlay draws the active cues, top first. */
const cueBoxes = async (target: Page): Promise<ReadonlyArray<Span>> => {
  const cues = target.getByTestId("subtitle-cue");
  const count = await cues.count();

  const boxes = await Promise.all(
    Array.from({ length: count }, (_, index) => cues.nth(index).boundingBox()),
  );

  return boxes
    .flatMap((box): ReadonlyArray<Span> =>
      box === null ? [] : [{ top: box.y, bottom: box.y + box.height }],
    )
    .toSorted((above, below) => above.top - below.top);
};

const cueAppearance = (target: Page) =>
  target
    .getByTestId("subtitle-cue")
    .first()
    .evaluate((element) => {
      const computed = getComputedStyle(element);

      return {
        color: computed.color,
        backgroundColor: computed.backgroundColor,
        textShadow: computed.textShadow,
        fontSize: computed.fontSize,
      };
    });

const seekElement = async (target: Page, seconds: number): Promise<void> => {
  await target.getByTestId("player-video").evaluate(async (element, to) => {
    if (!(element instanceof HTMLVideoElement)) return;

    const seeked = new Promise((resolve) => {
      element.addEventListener("seeked", resolve, { once: true });
    });

    element.currentTime = to;
    await seeked;
  }, seconds);
};

const tracksPanel = async (target: Page): Promise<Locator> => {
  const panel = target.getByRole("dialog", { name: TRACKS });

  if (!(await panel.isVisible())) {
    await revealControls(target);
    await target.getByRole("button", { name: TRACKS }).click();
  }

  return panel;
};

const closeTracks = async (target: Page): Promise<void> => {
  await target.keyboard.press("Escape");
  await expect(target.getByRole("dialog", { name: TRACKS })).toBeHidden();
};

const delayControl = (panel: Locator): Locator =>
  panel.getByRole("group", { name: "Subtitle delay" });

const chooseSubtitle = async (target: Page, name: string): Promise<void> => {
  const panel = await tracksPanel(target);

  await panel.getByRole("radiogroup", { name: "Subtitles" }).getByRole("radio", { name }).click();
};

const enterDelay = async (target: Page, seconds: string): Promise<void> => {
  const field = delayControl(await tracksPanel(target)).getByRole("textbox", {
    name: "Subtitle delay in seconds",
  });

  await field.fill(seconds);
  await field.press("Enter");
};

const repeat = async (times: number, act: () => Promise<void>): Promise<void> => {
  if (times === 0) return;
  await act();
  await repeat(times - 1, act);
};

/**
 * Waits until a stream the player just switched to plays past `seconds`. While its start seek is
 * under way the element already reports the target and not paused, so a pause then lands inside
 * the seek (ADS-173) instead of on a playing stream.
 */
const expectSwitchedPlayingPast = async (target: Page, seconds: number): Promise<void> => {
  await expect
    .poll(
      async () =>
        target
          .getByTestId("player-video")
          .evaluate(
            (element, past) =>
              element instanceof HTMLVideoElement &&
              !element.paused &&
              !element.seeking &&
              element.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA &&
              element.currentTime > past,
            seconds,
          ),
      { timeout: 30_000 },
    )
    .toBe(true);
};

const openPaused = async (target: Page, name: string): Promise<void> => {
  await target.goto(moviesPath(`/watch/${titleId(name)}?start=0`));
  await expectPlayingPast(target, 0.5);
  await target.getByTestId("player").press("k");
  await expect.poll(async () => (await videoState(target)).paused).toBe(true);
};

test("Earlier, Later, a typed delay, and Reset move the cues both ways while paused", async () => {
  await openPaused(page, FILM);
  await chooseSubtitle(page, "English");
  await expect.poll(() => showing(page)).toMatchObject({ starts: englishStarts(0) });

  const panel = await tracksPanel(page);
  const control = delayControl(panel);
  const field = control.getByRole("textbox", { name: "Subtitle delay in seconds" });

  await expect(field).toHaveValue("0.0");
  await expect(control.getByRole("button", { name: "Reset" })).toBeDisabled();
  await expect(control.getByRole("button", { name: "Earlier" })).toHaveAttribute(
    "aria-keyshortcuts",
    "G",
  );
  await expect(control.getByRole("button", { name: "Later" })).toHaveAttribute(
    "aria-keyshortcuts",
    "H",
  );

  await seekElement(page, 9);
  await expect.poll(() => showing(page)).toMatchObject({ active: [] });

  await repeat(10, () => control.getByRole("button", { name: "Later" }).click());

  await expect(field).toHaveValue("+1.0");
  await expect.poll(() => showing(page)).toMatchObject({ starts: englishStarts(1000), active: [] });

  await enterDelay(page, "-1.5");
  await expect(field).toHaveValue("−1.5");
  await expect
    .poll(() => showing(page))
    .toMatchObject({ starts: englishStarts(-1500), active: ["Ten seconds."] });
  await capture(page, "subtitle-delay-earlier");

  await enterDelay(page, "soon");
  await expect(field).toHaveValue("−1.5");
  await enterDelay(page, "45");
  await expect(field).toHaveValue("+30.0");
  await expect.poll(() => showing(page)).toMatchObject({ starts: englishStarts(30_000) });

  await control.getByRole("button", { name: "Reset" }).click();
  await expect(field).toHaveValue("0.0");
  await expect.poll(() => showing(page)).toMatchObject({ starts: englishStarts(0), active: [] });

  await closeTracks(page);

  const player = page.getByTestId("player");

  await repeat(3, () => player.press("h"));
  await expect(page.getByRole("status").filter({ hasText: "Subtitle delay" })).toContainText(
    "+0.3 s",
  );
  await expect.poll(() => showing(page)).toMatchObject({ starts: englishStarts(300) });
  await capture(page, "subtitle-delay-notice");

  await repeat(5, () => player.press("g"));
  await expect.poll(() => showing(page)).toMatchObject({ starts: englishStarts(-200) });
  await expect(page.getByRole("status").filter({ hasText: "Subtitle delay" })).toContainText(
    "−0.2 s",
  );

  const menu = page.getByRole("dialog", { name: "Command menu" });
  const playback = menu.getByRole("group", { name: "Playback" });

  await page.keyboard.press("ControlOrMeta+k");
  await expect(playback.getByRole("option", { name: /^Subtitles earlier/u })).toContainText("G");
  await expect(playback.getByRole("option", { name: /^Reset subtitle delay/u })).toBeVisible();
  await playback.getByRole("option", { name: /^Subtitles later/u }).click();
  await expect(menu).toBeHidden();
  await expect.poll(() => showing(page)).toMatchObject({ starts: englishStarts(-100) });
  await page.keyboard.press("ControlOrMeta+k");
  await playback.getByRole("option", { name: /^Reset subtitle delay/u }).click();
  await expect.poll(() => showing(page)).toMatchObject({ starts: englishStarts(0) });

  await repeat(2, () => player.press("g"));
  await expect.poll(() => showing(page)).toMatchObject({ starts: englishStarts(-200) });
});

test("the delay holds through seeks, playing, and a quality change to an hls.js transcode", async () => {
  const player = page.getByTestId("player");

  await player.press("ArrowRight");
  await player.press("ArrowLeft");
  await seekElement(page, 9.9);
  await expect
    .poll(() => showing(page))
    .toMatchObject({ starts: englishStarts(-200), active: ["Ten seconds."] });

  await player.press("k");
  await expectPlayingPast(page, 10.5);
  await expect.poll(() => showing(page)).toMatchObject({ starts: englishStarts(-200) });

  const before = streams.length;
  const panel = await tracksPanel(page);

  await panel
    .getByRole("radiogroup", { name: "Quality" })
    .getByRole("radio", { name: "480p" })
    .click();
  await expect
    .poll(() => streams.slice(before).at(-1))
    .toMatchObject({ mode: "transcode-software", height: 480 });
  await expectSwitchedPlayingPast(page, 11);
  await page.getByTestId("player").press("k");

  await expect
    .poll(async () => {
      const state = await videoState(page);

      return state.paused && state.readyState >= HAVE_CURRENT_DATA && state.currentTime > 10;
    })
    .toBe(true);

  const field = delayControl(await tracksPanel(page)).getByRole("textbox", {
    name: "Subtitle delay in seconds",
  });

  await expect(field).toHaveValue("−0.2");
  await expect.poll(() => showing(page)).toMatchObject({ starts: englishStarts(-200) });

  const at = (await videoState(page)).currentTime;
  const around = Math.round((at - 11) * 100) / 100;

  await enterDelay(page, String(around));
  await expect.poll(() => showing(page)).toMatchObject({ active: ["Ten seconds."] });
  await enterDelay(page, String(around + 3));
  await expect.poll(() => showing(page)).toMatchObject({ active: [] });

  const back = streams.length;

  await (
    await tracksPanel(page)
  )
    .getByRole("radiogroup", { name: "Quality" })
    .getByRole("radio", { name: "Auto" })
    .click();
  await expect.poll(() => streams.slice(back).at(-1)?.mode).toBe("direct");
});

test("another track starts at zero, Off keeps the delay, and the control says why it is off", async () => {
  await openPaused(page, FILM);
  await chooseSubtitle(page, "English");
  await enterDelay(page, "0.5");
  await expect.poll(() => showing(page)).toMatchObject({ starts: englishStarts(500) });

  const control = delayControl(await tracksPanel(page));
  const field = control.getByRole("textbox", { name: "Subtitle delay in seconds" });

  await chooseSubtitle(page, "French");
  await expect(field).toHaveValue("0.0");
  await expect
    .poll(() => showing(page))
    .toMatchObject({ label: "French", starts: [FRENCH[0].start * 1000] });

  await chooseSubtitle(page, "English");
  await expect(field).toHaveValue("0.0");
  await expect.poll(() => showing(page)).toMatchObject({ starts: englishStarts(0) });

  await enterDelay(page, "-0.7");
  await chooseSubtitle(page, "Off");
  await expect(control).toContainText("Subtitles are off");
  await expect(field).toBeDisabled();
  await expect(control.getByRole("button", { name: "Later" })).toBeDisabled();
  await capture(page, "subtitle-delay-off");
  await closeTracks(page);
  await page.getByTestId("player").press("h");
  await expect(page.getByRole("status").filter({ hasText: "Subtitle delay" })).toContainText(
    "Subtitles are off",
  );

  await chooseSubtitle(page, "English");
  await expect(field).toHaveValue("−0.7");
  await expect.poll(() => showing(page)).toMatchObject({ starts: englishStarts(-700) });

  await page.reload();
  await expectPlayingPast(page, 0.5);
  await chooseSubtitle(page, "English");
  await expect(field).toHaveValue("0.0");
});

test("a picture subtitle is drawn into the video, so its delay is off with the reason", async () => {
  await openPaused(page, PICTURES);
  await chooseSubtitle(page, "English (VobSub)");

  const control = delayControl(await tracksPanel(page));

  await expect(control).toContainText("Burned into the video");
  await expect(control.getByRole("button", { name: "Earlier" })).toBeDisabled();
  await expect(control.getByRole("textbox")).toBeDisabled();
  await expect(control).toContainText("Appearance");
  await expect.poll(() => streams.at(-1)?.burnedInSubtitle).toBeDefined();
  await capture(page, "subtitle-delay-burned-in");
  await closeTracks(page);
  await page.getByTestId("player").press("k");
  await expectSwitchedPlayingPast(page, 1);
  expect(await showing(page)).toBeNull();
  await capture(page, "subtitle-picture");
});

test("authored subtitles use their own style without an extra WebVTT overlay", async () => {
  await openPaused(page, FILM);
  await chooseSubtitle(page, "Spanish");
  const panel = await tracksPanel(page);

  await expect(delayControl(panel)).toContainText("Burned into the video");
  await expect(panel.getByRole("button", { name: "Appearance" })).toHaveCount(0);
  await expect.poll(() => streams.at(-1)?.burnedInSubtitle).toMatch(/^x/u);
  await closeTracks(page);
  await page.getByTestId("player").press("k");
  await expectSwitchedPlayingPast(page, 2);
  expect(await showing(page)).toBeNull();
  await capture(page, "subtitle-authored");
});

test("subtitles rise above the controls, and a line keeps its place until it ends", async () => {
  await openPaused(page, FILM);
  await chooseSubtitle(page, "English");
  await closeTracks(page);
  await expect.poll(() => showing(page)).toMatchObject({ starts: englishStarts(0) });

  await seekElement(page, LONG_LINE.start + 0.5);
  await expect.poll(() => showing(page)).toMatchObject({ active: [LONG_LINE.text] });

  const controls = page.locator('[data-slot="player-controls"]');
  const row = await controls.locator("> div").first().boundingBox();
  const video = await page.getByTestId("player-video").boundingBox();

  if (row === null || video === null) throw new Error("The player is not on screen");

  const raised = await cueBoxes(page);

  expect(raised).toHaveLength(1);
  expect(raised[0]?.bottom).toBeLessThanOrEqual(row.y);

  const scrubberBox = await page.locator('[data-slot="scrubber"]').boundingBox();

  if (scrubberBox === null) throw new Error("Missing scrubber");
  await page.mouse.move(
    scrubberBox.x + scrubberBox.width / 2,
    scrubberBox.y + scrubberBox.height / 2,
  );
  await expect(page.locator('[data-slot="scrubber-hover"]')).toBeVisible();
  expect(
    await page.evaluate(() => {
      const overlay = document.querySelector('[data-slot="subtitle-overlay"]');
      const bar = document.querySelector('[data-slot="player-controls"]');

      if (overlay === null || bar === null) return null;

      return {
        controlsAfterOverlay:
          (overlay.compareDocumentPosition(bar) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
        overlayZIndex: getComputedStyle(overlay).zIndex,
      };
    }),
  ).toEqual({ controlsAfterOverlay: true, overlayZIndex: "auto" });
  await page.mouse.move(10, 10);
  await capture(page, "subtitles-above-controls");

  await page.getByTestId("player").press("k");
  await expect(controls).toHaveCSS("opacity", "0", { timeout: 10_000 });
  await expect.poll(() => showing(page)).toMatchObject({ active: [LONG_LINE.text] });
  expect(await cueBoxes(page)).toEqual(raised);

  await expectPlayingPast(page, LONG_LINE.end + 0.2);
  await expect(page.getByTestId("subtitle-cue")).toHaveCount(0);

  await seekElement(page, ENGLISH[0].start + 0.5);
  await expect.poll(() => showing(page)).toMatchObject({ active: [ENGLISH[0].text] });

  const lowered = await cueBoxes(page);

  expect(lowered).toHaveLength(1);
  expect(lowered[0]?.bottom).toBeGreaterThan(raised[0]?.bottom ?? 0);
  expect(lowered[0]?.bottom).toBeLessThanOrEqual(video.y + video.height);
  await capture(page, "subtitles-at-the-bottom");
});

test("on a phone the delay sits under the subtitles too, without keycaps", async ({ browser }) => {
  if (stack === null) return;

  const handset = await signedInPage(browser, owner.person, { ...devices["iPhone 13 landscape"] });
  const phone = handset.context();

  await handset.goto(moviesPath(`/watch/${titleId(FILM)}?start=0`));
  await expectPlayingPast(handset, 0.5);
  await handset.getByTestId("player-video").tap();
  await handset.getByRole("button", { name: "Off", exact: true }).tap();

  const panel = handset.getByRole("dialog", { name: TRACKS });

  await panel
    .getByRole("radiogroup", { name: "Subtitles" })
    .getByRole("radio", { name: "English" })
    .tap();

  await panel.getByRole("button", { name: /^Subtitle timing/u }).tap();

  const control = delayControl(panel);
  const later = control.getByRole("button", { name: "Later" });

  await later.tap();
  await expect(control.getByRole("textbox")).toHaveValue("+0.1");
  await expect(later).toHaveText("");
  await expect.poll(() => showing(handset)).toMatchObject({ starts: englishStarts(100) });
  await capture(handset, "subtitle-delay-phone");
  await panel.getByRole("button", { name: "Done", exact: true }).tap();
  await panel.getByRole("button", { name: "Appearance" }).tap();
  await panel.getByRole("radio", { name: "Small" }).tap();
  await expect(handset.getByTestId("player-video")).toHaveAttribute("data-subtitle-size", "small");
  const none = panel.getByRole("radio", { name: "None" });
  await expect(none).toBeInViewport({ ratio: 1 });
  await none.tap();
  await expect(handset.getByTestId("player-video")).toHaveAttribute(
    "data-subtitle-backdrop",
    "none",
  );
  await capture(handset, "subtitle-appearance-phone");
  await panel.getByRole("radio", { name: "Shadow" }).tap();
  await panel.getByRole("radio", { name: "Medium" }).tap();
  await expect
    .poll(async () => (await owner.platform.core.settings.get()).user.subtitleStyle.size)
    .toBe("medium");
  await phone.close();
});

test("Appearance updates the active cue and syncs the whole style without a new stream", async () => {
  await openPaused(page, FILM);
  await chooseSubtitle(page, "English");
  await seekElement(page, LONG_LINE.start + 0.5);
  await expect.poll(() => showing(page)).toMatchObject({ active: [LONG_LINE.text] });
  const before = streams.length;
  const panel = await tracksPanel(page);
  const video = page.getByTestId("player-video");
  const [medium] = await cueBoxes(page);

  await capture(page, "subtitle-appearance-before");
  await panel.getByRole("button", { name: "Appearance" }).click();
  await panel.getByRole("radio", { name: "Large" }).click();
  await panel.getByRole("radio", { name: "Yellow" }).click();
  await panel.getByRole("radio", { name: "Box" }).click();
  const style = { size: "large", color: "yellow", backdrop: "box" } as const;

  await expect
    .poll(async () => (await owner.platform.core.settings.get()).user.subtitleStyle)
    .toEqual(style);
  await expect(video).toHaveAttribute("data-subtitle-color", "yellow");
  await expect(video).toHaveAttribute("data-subtitle-backdrop", "box");
  await expect
    .poll(() => cueAppearance(page))
    .toMatchObject({
      color: "rgb(253, 224, 71)",
      backgroundColor: "rgba(0, 0, 0, 0.75)",
      textShadow: "none",
    });
  const [large] = await cueBoxes(page);

  if (medium === undefined || large === undefined) throw new Error("Missing active cue");
  expect(large.bottom - large.top).toBeGreaterThan(medium.bottom - medium.top);
  await capture(page, "subtitle-appearance");
  await closeTracks(page);
  await expect(page.getByRole("button", { name: TRACKS })).not.toBeFocused();

  const opener = page.getByRole("button", { name: TRACKS });

  await opener.press("Enter");
  await panel.getByRole("button", { name: "Appearance" }).press("Enter");
  await expect(panel.getByRole("button", { name: "Back to tracks" })).toBeFocused();
  const hint = page.getByRole("tooltip").filter({ hasText: "Subtitles" });
  await expect(hint).toBeHidden();
  await page.keyboard.press("Tab");
  await page.keyboard.press("ArrowLeft");
  await expect
    .poll(async () => (await owner.platform.core.settings.get()).user.subtitleStyle)
    .toEqual({ ...style, size: "medium" });
  await page.keyboard.press("k");
  await expectPlayingPast(page, LONG_LINE.start + 1);
  await closeTracks(page);
  await expect(opener).toBeFocused();

  await owner.platform.core.settings.set({
    subtitleStyle: { size: "medium", color: "white", backdrop: "none" },
  });
  await expect
    .poll(() => cueAppearance(page))
    .toMatchObject({
      color: "rgb(255, 255, 255)",
      backgroundColor: "rgba(0, 0, 0, 0)",
      textShadow: "none",
    });

  await owner.platform.core.settings.set({
    subtitleStyle: { size: "medium", color: "white", backdrop: "shadow" },
  });
  await expect(video).toHaveAttribute("data-subtitle-backdrop", "shadow");
  await expect
    .poll(async () => {
      const appearance = await cueAppearance(page);

      return {
        color: appearance.color,
        backgroundColor: appearance.backgroundColor,
        hasShadow: appearance.textShadow !== "none",
      };
    })
    .toEqual({
      color: "rgb(255, 255, 255)",
      backgroundColor: "rgba(0, 0, 0, 0)",
      hasShadow: true,
    });
  expect(await showing(page)).toMatchObject({
    active: [LONG_LINE.text],
    mode: "hidden",
    hiddenCount: 1,
    showingCount: 0,
  });
  expect(streams).toHaveLength(before);

  await opener.press("Enter");
  await expect(panel.getByRole("radiogroup", { name: "Subtitles" })).toBeVisible();
  await expect(hint).toBeHidden();
  await closeTracks(page);
  await expect(opener).toBeFocused();
});

test("subtitle backdrop options ignore OS caption overrides", async ({ baseURL, playwright }) => {
  if (baseURL === undefined) throw new Error("The subtitle suite runs at a baseURL");

  const executablePath = process.env["E2E_CHROMIUM"];

  // Playwright's headless shell ignores --force-caption-style; full Chromium honors it.
  const overridden = await playwright.chromium.launch({
    ...(executablePath === undefined || executablePath === ""
      ? { channel: "chromium" }
      : { executablePath }),
    args: ['--force-caption-style={"background-color":"rgba(0, 0, 0, 0.8) !important"}'],
  });

  try {
    const probeContext = await overridden.newContext();
    const probePage = await probeContext.newPage();

    try {
      await probePage.setContent('<video id="probe" muted width="320" height="180"></video>');
      await probePage.evaluate(async () => {
        const canvas = document.createElement("canvas");
        canvas.width = 320;
        canvas.height = 180;
        canvas.getContext("2d")?.fillRect(0, 0, 320, 180);

        const video = document.getElementById("probe");

        if (!(video instanceof HTMLVideoElement)) throw new Error("Missing probe video");
        video.srcObject = canvas.captureStream(1);

        const track = video.addTextTrack("subtitles", "Probe", "en");
        track.mode = "showing";
        track.addCue(new VTTCue(0, 60, "Native override probe"));
        await video.play();
      });

      const cdp = await probeContext.newCDPSession(probePage);

      await cdp.send("DOM.enable");
      await cdp.send("CSS.enable");

      type DomNode = Awaited<ReturnType<typeof cdp.send<"DOM.getDocument">>>["root"];

      const findNativeCueBox = (node: DomNode): number | null => {
        const attrs = node.attributes ?? [];

        for (let index = 0; index < attrs.length; index += 2) {
          if (
            attrs[index] === "pseudo" &&
            attrs[index + 1] === "-webkit-media-text-track-display"
          ) {
            const box = (node.children ?? []).find((child) => child.nodeType === 1);

            if (box !== undefined) return box.nodeId;
          }
        }

        for (const child of [...(node.shadowRoots ?? []), ...(node.children ?? [])]) {
          const hit = findNativeCueBox(child);

          if (hit !== null) return hit;
        }

        return null;
      };

      await expect
        .poll(async () => {
          const { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true });
          const cueBoxId = findNativeCueBox(root);

          if (cueBoxId === null) return null;

          const { computedStyle } = await cdp.send("CSS.getComputedStyleForNode", {
            nodeId: cueBoxId,
          });

          return computedStyle.find((entry) => entry.name === "background-color")?.value ?? null;
        })
        .toBe("rgba(0, 0, 0, 0.8)");
    } finally {
      await probeContext.close();
    }

    const overriddenPage = await signedInPage(overridden, owner.person, {
      ...devices["Desktop Chrome"],
      baseURL,
    });

    await openPaused(overriddenPage, FILM);
    await chooseSubtitle(overriddenPage, "English");
    await seekElement(overriddenPage, LONG_LINE.start + 0.5);
    await expect
      .poll(() => showing(overriddenPage))
      .toMatchObject({
        active: [LONG_LINE.text],
        mode: "hidden",
        hiddenCount: 1,
        showingCount: 0,
      });

    // If native controls or OS accessibility flip a track back to showing, Lar hides it again.
    await overriddenPage.getByTestId("player-video").evaluate((element) => {
      if (!(element instanceof HTMLVideoElement)) return;

      for (const track of Array.from(element.textTracks)) {
        if (track.mode === "hidden") track.mode = "showing";
      }
    });
    await expect
      .poll(() => showing(overriddenPage))
      .toMatchObject({
        active: [LONG_LINE.text],
        mode: "hidden",
        hiddenCount: 1,
        showingCount: 0,
      });

    const panel = await tracksPanel(overriddenPage);

    await panel.getByRole("button", { name: "Appearance" }).click();

    await panel.getByRole("radio", { name: "None" }).click();
    await expect
      .poll(() => cueAppearance(overriddenPage))
      .toMatchObject({ backgroundColor: "rgba(0, 0, 0, 0)", textShadow: "none" });

    await panel.getByRole("radio", { name: "Shadow" }).click();
    await expect
      .poll(async () => {
        const style = await cueAppearance(overriddenPage);

        return { bg: style.backgroundColor, hasShadow: style.textShadow !== "none" };
      })
      .toEqual({ bg: "rgba(0, 0, 0, 0)", hasShadow: true });

    await panel.getByRole("radio", { name: "Box" }).click();
    await expect
      .poll(() => cueAppearance(overriddenPage))
      .toMatchObject({ backgroundColor: "rgba(0, 0, 0, 0.75)", textShadow: "none" });
    await expect
      .poll(() => showing(overriddenPage))
      .toMatchObject({
        mode: "hidden",
        hiddenCount: 1,
        showingCount: 0,
      });

    await panel.getByRole("radio", { name: "Shadow" }).click();
    await overriddenPage.context().close();
  } finally {
    await overridden.close();
  }
});
