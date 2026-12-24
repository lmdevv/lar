/**
 * The player on a show: the next-episode card, Autoplay, the still-watching question, and the
 * episode picker, with a mouse and by touch. The fallback from HEVC runs last, on two of the films
 * that `player.spec.ts` plays.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MEDIA_ROUTES } from "@lar-media/contracts/media-playback";
import { formatTimecode } from "@lar-media/ui/lib/timecode";
import { devices, expect, test } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";

import { drawStill } from "../stack/fixture-library";
import { NO_STACK, moviesPath, reachableStack, signedInPage } from "../stack/people";
import type { Client } from "../stack/people";
import {
  capture,
  clickScrubber,
  encodeClip,
  episodeNfo,
  expectPlayingPast,
  leaveDialog,
  leaveWithEscape,
  revealControls,
  showNfo,
  videoState,
  writeText,
} from "./playback-stack";
import { askForHevcFirst } from "./negotiated-streams";
import {
  IDLE_MS,
  MOVIES,
  SETUP_TIMEOUT_MS,
  TRACKS,
  controlsShown,
  openPlayerStage,
  writeFilm,
} from "./player-stage";
import type { PlayerStage } from "./player-stage";

const stack = await reachableStack();

test.skip(stack === null, NO_STACK);

test.describe.configure({ mode: "serial" });

const SHOW = "Tide Tables";

const EPISODES = ["Low Water", "Slack Tide", "Spring Tide"] as const;

const SLACK_TIDE = {
  plot: "The harbor master's daughter comes home to the lighthouse; the ferry crew argues over the night timetable; the keeper's log goes missing.",
  runtimeMinutes: 48,
} as const;

const SEASON_TWO = ["Neap Tide"] as const;

const EPISODE_SECONDS = 30;

let workspace = "";

let setup: PlayerStage | undefined;

let owner: Client;

let page: Page;

let titleId: PlayerStage["titleId"];

let playFromStart: PlayerStage["playFromStart"];

type EpisodeId = Awaited<
  ReturnType<Client["platform"]["movies"]["titles"]["episodes"]>
>["page"][number]["id"];

const episodes: Array<EpisodeId> = [];

const seasonTwo: Array<EpisodeId> = [];

test.beforeAll(async ({ browser }) => {
  if (stack === null) return;

  test.setTimeout(SETUP_TIMEOUT_MS);
  workspace = await mkdtemp(join(tmpdir(), "media-web-episodes-"));

  const films = join(workspace, "Films");
  const shows = join(workspace, "Shows");
  const showFolder = join(shows, `${SHOW} (2020)`, "Season 01");

  await Promise.all([
    writeFilm(films, MOVIES.direct),
    writeFilm(films, MOVIES.remux),
    writeText(join(shows, `${SHOW} (2020)`, "tvshow.nfo"), showNfo(SHOW, 2020)),
    ...EPISODES.flatMap((name, index) => {
      const stem = join(showFolder, `${SHOW} - S01E0${String(index + 1)}`);

      const second = name === EPISODES[1];

      return [
        encodeClip(`${stem}.mp4`, {
          seconds: EPISODE_SECONDS,
          video: "h264",
          audio: [{ codec: "aac", language: "eng" }],
        }),
        writeText(`${stem}.nfo`, episodeNfo(1, index + 1, name, second ? SLACK_TIDE : {})),
        ...(second ? [drawStill(browser, name, `${stem}-thumb.jpg`)] : []),
      ];
    }),
    ...SEASON_TWO.flatMap((name, index) => {
      const stem = join(
        shows,
        `${SHOW} (2020)`,
        "Season 02",
        `${SHOW} - S02E0${String(index + 1)}`,
      );

      return [
        encodeClip(`${stem}.mp4`, {
          seconds: EPISODE_SECONDS,
          video: "h264",
          audio: [{ codec: "aac", language: "eng" }],
        }),
        writeText(`${stem}.nfo`, episodeNfo(2, index + 1, name)),
      ];
    }),
  ]);
  setup = await openPlayerStage(stack, browser, workspace, [
    { name: "Playback films", folder: films },
    { name: "Playback shows", folder: shows },
  ]);
  ({ owner, page, titleId, playFromStart } = setup);

  const season = (seasonNumber: number) =>
    owner.platform.movies.titles.episodes({
      titleId: titleId(SHOW),
      seasonNumber,
      paginationOpts: { numItems: 100, cursor: null },
    });

  episodes.push(...(await season(1)).page.map((episode) => episode.id));
  seasonTwo.push(...(await season(2)).page.map((episode) => episode.id));
});

test.afterAll(async () => {
  if (stack === null) return;

  await setup?.close();
  await rm(workspace, { recursive: true, force: true });
});

test("the next episode plays itself after the countdown; Watch credits cancels it", async () => {
  const [first, second] = episodes;

  if (first === undefined || second === undefined) throw new Error("The show has no episodes");

  await page.goto(moviesPath(`/watch/${titleId(SHOW)}?episodeId=${first}&start=0`));
  await expectPlayingPast(page, 0.5);

  const player = page.getByTestId("player");

  await player.press("l");
  await player.press("l");
  await player.press("ArrowRight");
  await expect(page.getByRole("button", { name: "Watch credits" })).toBeVisible({
    timeout: 10_000,
  });

  const card = page.getByRole("region", { name: "Next episode" });
  const still = card.locator('[data-slot="next-episode-still"]');
  const image = still.locator('[data-slot="next-episode-image"]');

  await expect(card.getByRole("heading", { name: EPISODES[1] })).toBeVisible();
  await expect(card).toContainText("S1:E2 · 48m");
  await expect(card).toContainText(SLACK_TIDE.plot);
  await expect(image).toHaveCSS("background-image", /^url\(/u);
  await expect(card.getByRole("button", { name: "Play next" })).toBeFocused();
  await expect(card.getByRole("button", { name: "Play next" })).toHaveAccessibleName("Play next");
  await expect(card.getByRole("button", { name: "Play next" })).toHaveAccessibleDescription(
    /^Starts in \d+ seconds?$/u,
  );
  const frame = await player.boundingBox();

  await expect.poll(() => page.getByTestId("player-video").boundingBox()).toEqual(frame);
  await capture(page, "07-05-autoplay-next");
  await expect(page).toHaveURL(new RegExp(`episodeId=${second}`, "u"), { timeout: 20_000 });
  await expectPlayingPast(page, 0.5);

  await player.press("l");
  await player.press("l");
  await player.press("ArrowRight");

  const credits = page.getByRole("button", { name: "Watch credits" });

  await expect(credits).toBeVisible({ timeout: 10_000 });

  await expect(card.getByRole("heading", { name: EPISODES[2] })).toBeVisible();
  await expect(image).toHaveCount(0);
  await expect(still.locator("svg")).toBeVisible();

  const video = page.getByTestId("player-video");
  const onCredits = { position: { x: 200, y: 450 } } as const;

  await video.click(onCredits);
  await expect(card).toBeHidden();
  await expect.poll(() => controlsShown(page)).toBe(true);
  await page.waitForTimeout(11_000);
  await expect(page).toHaveURL(new RegExp(`episodeId=${second}`, "u"));
  await video.click(onCredits);
  await expect(credits).toBeVisible();

  await player.press("Escape");
  await expect(leaveDialog(page)).toBeVisible();
  await page.waitForTimeout(11_000);
  await expect(page).toHaveURL(new RegExp(`episodeId=${second}`, "u"));
  await page.keyboard.press("Escape");
  await expect(leaveDialog(page)).toBeHidden();
  await credits.click();
  await expect(credits).toBeHidden();
  await expect
    .poll(async () => (await videoState(page)).currentTime, { timeout: 15_000 })
    .toBeGreaterThan(29);
  await expect(page).toHaveURL(new RegExp(`episodeId=${second}`, "u"));
});

test("with Autoplay off, the card offers the next episode without a countdown", async () => {
  const [first] = episodes;

  if (first === undefined) throw new Error("The show has no episodes");

  await owner.platform.core.settings.set({ autoplay: false });

  try {
    await page.goto(moviesPath(`/watch/${titleId(SHOW)}?episodeId=${first}&start=0`));
    await expectPlayingPast(page, 0.5);

    const player = page.getByTestId("player");

    await player.press("l");
    await player.press("l");
    await player.press("ArrowRight");

    const card = page.getByRole("region", { name: "Next episode" });
    const playNext = card.getByRole("button", { name: "Play next" });

    await expect(playNext).toBeVisible({ timeout: 10_000 });
    await expect(playNext).toHaveAccessibleDescription("");
    await expect(card.locator('[data-slot="countdown-seconds"]')).toHaveCount(0);
    await capture(page, "07-06-autoplay-off");
    await page.waitForTimeout(11_000);
    await expect(page).toHaveURL(new RegExp(`episodeId=${first}`, "u"));
    await expect(card).toBeVisible();
  } finally {
    await owner.platform.core.settings.set({ autoplay: true });
  }
});

test("after two autoplay jumps with no click or key press, the third asks instead of playing", async () => {
  test.setTimeout(150_000);

  const [first, second, third] = episodes;

  if (first === undefined || second === undefined || third === undefined) {
    throw new Error("The show has no episodes");
  }

  const player = page.getByTestId("player");

  // Autoplay resumes each episode where it was left, so this leaves the next two about 3 s short
  // of their credits, and short of the 90% that would count them watched.
  const leaveShortOfCredits = async (episode: EpisodeId): Promise<void> => {
    await page.goto(moviesPath(`/watch/${titleId(SHOW)}?episodeId=${episode}&start=0`));
    await expectPlayingPast(page, 0.5);
    await clickScrubber(page, 0.8);
    await expectPlayingPast(page, 20);
    await leaveWithEscape(page);
    await expect(page).toHaveURL(new RegExp(`/title/${titleId(SHOW)}`, "u"));
  };

  await leaveShortOfCredits(second);
  await leaveShortOfCredits(third);
  await page.goto(moviesPath(`/watch/${titleId(SHOW)}?episodeId=${first}&start=0`));
  await expectPlayingPast(page, 0.5);
  await player.press("l");
  await player.press("l");
  await player.press("ArrowRight");
  await expect(page).toHaveURL(new RegExp(`episodeId=${second}`, "u"), { timeout: 30_000 });
  await expectPlayingPast(page, 20);
  // Moving the pointer is not an answer to the question to come.
  await revealControls(page);
  await expect(page).toHaveURL(new RegExp(`episodeId=${third}`, "u"), { timeout: 30_000 });

  const asking = page.getByRole("dialog", { name: "Are you still watching?" });

  await expect(asking).toBeVisible({ timeout: 30_000 });
  await expect(page).toHaveURL(new RegExp(`episodeId=${third}`, "u"));
  await expect.poll(async () => (await videoState(page)).paused).toBe(true);
  await expect(asking.getByRole("button", { name: "Continue watching" })).toBeFocused();
  await capture(page, "07-07-still-watching");
  await asking.getByRole("button", { name: "I'm done" }).click();
  await expect(page).toHaveURL(new RegExp(`/title/${titleId(SHOW)}`, "u"));
});

test("the episode picker browses seasons and plays earlier and later episodes in the player", async () => {
  const [first, second] = episodes;
  const [later] = seasonTwo;

  if (first === undefined || second === undefined || later === undefined) {
    throw new Error("The show has no episodes");
  }

  await page.goto(moviesPath(`/watch/${titleId(SHOW)}?episodeId=${second}&start=0`));
  await expectPlayingPast(page, 0.5);

  const player = page.getByTestId("player");
  const button = page.getByRole("button", { name: "Episodes", exact: true });
  const picker = page.getByRole("dialog", { name: "Episodes" });
  const current = picker.locator('[aria-current="true"]');

  await revealControls(page);
  await expect(page.getByRole("button", { name: "Next episode" })).toBeVisible();
  await button.click();
  await expect(picker).toBeVisible();

  await expect(picker.getByRole("button", { name: "Season 1", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(picker.locator('[data-slot="episode-row"]')).toHaveText([
    new RegExp(`^1\\s*${EPISODES[0]}`, "u"),
    new RegExp(`^2\\s*${EPISODES[1]}`, "u"),
    new RegExp(`^3\\s*${EPISODES[2]}`, "u"),
  ]);
  await expect(current).toContainText(EPISODES[1]);
  await expect(current).toBeFocused();

  await page.waitForTimeout(IDLE_MS);
  expect(await controlsShown(page)).toBe(true);
  await capture(page, "07-14-episode-picker");

  const volume = (await videoState(page)).volume;

  await page.keyboard.press("ArrowDown");
  await expect(picker.getByRole("button", { name: new RegExp(EPISODES[2], "u") })).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowUp");
  await expect(picker.getByRole("button", { name: new RegExp(EPISODES[0], "u") })).toBeFocused();
  expect((await videoState(page)).volume).toBe(volume);

  await page.keyboard.press("Escape");
  await expect(picker).toBeHidden();
  await expect(leaveDialog(page)).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`episodeId=${second}`, "u"));
  expect((await videoState(page)).paused).toBe(false);

  await revealControls(page);
  await button.click();
  await picker.getByRole("button", { name: "Season 2", exact: true }).click();
  await expect(picker.locator('[data-slot="episode-row"]')).toHaveText([
    new RegExp(`^1\\s*${SEASON_TWO[0]}`, "u"),
  ]);
  await capture(page, "07-15-episode-picker-season");
  await picker.getByRole("button", { name: new RegExp(SEASON_TWO[0], "u") }).click();
  await expect(page).toHaveURL(new RegExp(`episodeId=${later}`, "u"));
  await expectPlayingPast(page, 0.5);

  await player.press("f");
  await expect
    .poll(() => page.evaluate(() => document.fullscreenElement?.getAttribute("data-testid")))
    .toBe("player");
  await revealControls(page);
  await button.click();
  await expect(current).toContainText(SEASON_TWO[0]);
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          document.fullscreenElement?.contains(
            document.querySelector('[data-slot="episode-list"]'),
          ) ?? false,
      ),
    )
    .toBe(true);

  await page.keyboard.press("Escape");
  await expect(picker).toBeHidden();
  expect(await page.evaluate(() => document.fullscreenElement !== null)).toBe(true);
  await revealControls(page);
  await button.click();
  await picker.getByRole("button", { name: "Season 1", exact: true }).click();
  await picker.getByRole("button", { name: new RegExp(EPISODES[0], "u") }).click();
  await expect(page).toHaveURL(new RegExp(`episodeId=${first}`, "u"));
  await expectPlayingPast(page, 0.5);
  await page.evaluate(() => document.exitFullscreen().catch(() => undefined));

  await playFromStart(MOVIES.direct, "direct");
  await revealControls(page);
  await expect(page.getByRole("button", { name: "Mute", exact: true })).toBeVisible();
  await expect(button).toHaveCount(0);
});

test("touch: a tap opens the volume slider before muting, and the picker plays an episode", async ({
  browser,
}) => {
  if (stack === null) return;

  const [first, second] = episodes;

  if (first === undefined || second === undefined) throw new Error("The show has no episodes");

  const touch = await signedInPage(browser, owner.person, {
    ...devices["Galaxy Tab S9 landscape"],
  });

  const tablet = touch.context();

  await touch.goto(moviesPath(`/watch/${titleId(SHOW)}?episodeId=${first}&start=0`));
  await expectPlayingPast(touch, 0.5);
  await revealControls(touch);

  const slider = touch.getByRole("slider", { name: "Volume" });

  await touch.getByRole("button", { name: "Mute", exact: true }).tap();
  await expect(slider).toBeVisible();
  expect((await videoState(touch)).muted).toBe(false);
  await touch.getByRole("button", { name: "Mute", exact: true }).tap();
  await expect.poll(async () => (await videoState(touch)).muted).toBe(true);
  await touch.getByRole("button", { name: "Unmute", exact: true }).tap();
  await expect.poll(async () => (await videoState(touch)).muted).toBe(false);

  await expect(slider).toHaveCount(0, { timeout: 6_000 });

  await touch.getByRole("button", { name: "Episodes", exact: true }).tap();
  await expect(slider).toHaveCount(0);

  const picker = touch.getByRole("dialog", { name: "Episodes" });

  await picker.getByRole("button", { name: new RegExp(EPISODES[1], "u") }).tap();
  await expect(touch).toHaveURL(new RegExp(`episodeId=${second}`, "u"));
  await expectPlayingPast(touch, 0.5);
  await tablet.close();

  const handset = await signedInPage(browser, owner.person, { ...devices["iPhone 13 landscape"] });
  const phone = handset.context();

  await handset.goto(moviesPath(`/watch/${titleId(SHOW)}?episodeId=${second}&start=0`));
  await expectPlayingPast(handset, 0.5);
  await handset.getByTestId("player-video").tap();
  await handset.getByRole("button", { name: "Episodes", exact: true }).tap();

  const phonePicker = handset.getByRole("dialog", { name: "Episodes" });

  await expect(phonePicker.locator('[aria-current="true"]')).toContainText(EPISODES[1]);
  await expect(phonePicker).toHaveCSS("opacity", "1");

  const pill = await handset.getByRole("button", { name: "Episodes", exact: true }).boundingBox();
  const panel = await phonePicker.boundingBox();

  if (pill === null || panel === null) throw new Error("The picker is not on screen");
  expect(panel.y).toBeGreaterThanOrEqual(0);
  expect(panel.y + panel.height).toBeLessThanOrEqual(pill.y);
  await capture(handset, "07-16-ios-episode-picker");
  await phonePicker.getByRole("button", { name: new RegExp(EPISODES[0], "u") }).tap();
  await expect(handset).toHaveURL(new RegExp(`episodeId=${first}`, "u"));
  await phone.close();
});

for (const layout of ["desktop", "phone"] as const) {
  test(`${layout} playback speed survives a seek and resets for the next episode`, async ({
    browser,
  }) => {
    const [first, second] = episodes;

    if (first === undefined || second === undefined) throw new Error("The show has no episodes");

    const phone = layout === "phone";

    const viewer = await signedInPage(
      browser,
      owner.person,
      phone ? devices["iPhone 13 landscape"] : undefined,
    );

    const activate = (button: Locator) => (phone ? button.tap() : button.click());
    const video = viewer.getByTestId("player-video");
    const speed = viewer.getByRole("button", { name: /^Playback speed/u });

    try {
      await viewer.goto(moviesPath(`/watch/${titleId(SHOW)}?episodeId=${first}&start=0`));
      await expectPlayingPast(viewer, 0.5);

      if (!phone) {
        await revealControls(viewer);
        await speed.press("Enter");
        await expect(viewer.getByRole("menuitemradio", { name: "1×", exact: true })).toBeChecked();
        await viewer.keyboard.press("Escape");
        await expect(speed).toBeFocused();
        await expect(leaveDialog(viewer)).toBeHidden();
      }

      await activate(speed);
      await expect(viewer.getByRole("menuitemradio")).toHaveText([
        "0.5×",
        "0.75×",
        "1×",
        "1.25×",
        "1.5×",
        "2×",
      ]);
      await capture(viewer, `speed-${layout}`);
      await activate(viewer.getByRole("menuitemradio", { name: "1.5×", exact: true }));
      await expect(speed).not.toBeFocused();
      await expect(video).toHaveJSProperty("playbackRate", 1.5);

      const start = await videoState(viewer);

      await expectPlayingPast(viewer, start.currentTime + 2);

      const end = await videoState(viewer);
      const elapsed = (end.at - start.at) / 1000;
      const rate = (end.currentTime - start.currentTime) / elapsed;

      expect(rate).toBeGreaterThan(1.4);
      expect(rate).toBeLessThan(1.6);

      if (phone) await viewer.getByRole("button", { name: "Forward 10 seconds" }).tap();
      else await viewer.keyboard.press("l");
      await expectPlayingPast(viewer, end.currentTime + 9, 5_000);
      await expect(video).toHaveJSProperty("playbackRate", 1.5);

      await activate(viewer.getByRole("button", { name: "Episodes", exact: true }));
      await activate(viewer.getByRole("button", { name: new RegExp(EPISODES[1], "u") }));
      await expect(viewer).toHaveURL(new RegExp(`episodeId=${second}`, "u"));
      await expectPlayingPast(viewer, 0.5);
      await expect(video).toHaveJSProperty("playbackRate", 1);
      await expect(speed).toHaveAccessibleName("Playback speed");
    } finally {
      await viewer.context().close();
    }
  });
}

/** Lists HEVC in Media Source Extensions, as a browser does that names a decoder it cannot use. */
const listHevc = (): void => {
  const source = window.MediaSource;
  const supported = source.isTypeSupported.bind(source);

  source.isTypeSupported = (type) => type.includes("hvc1") || supported(type);
};

test("a stream that fails in HEVC gives way once to one without it, which plays, and HEVC stays off", async ({
  browser,
}) => {
  if (stack === null) return;

  const viewer = await signedInPage(browser, owner.person);
  const asked = await askForHevcFirst(viewer);
  const answered = () => asked.map((each) => each.answered?.codec);
  const panel = viewer.getByRole("dialog", { name: TRACKS });

  await viewer.context().addInitScript(listHevc);
  await viewer.goto(moviesPath(`/watch/${titleId(MOVIES.remux)}?start=0`));
  await expectPlayingPast(viewer, 1, 60_000);

  // This Chromium has no HEVC decoder, so hls.js cannot buffer the HEVC transcode, and the player
  // asks again without HEVC. It decodes AV1, but not power-efficiently, so H.264 comes next, here
  // copied from the file; a browser that decodes AV1 efficiently would get AV1 before H.264.
  expect(answered()).toStrictEqual(["hevc", "h264"]);
  expect(asked[0]?.codecs).toContain("hevc");
  expect(asked[1]?.codecs).not.toContain("hevc");
  expect(asked.map((each) => each.answered?.mode)).toStrictEqual(["transcode-software", "remux"]);

  // Playing on asks for nothing more: the fallback runs once.
  await expectPlayingPast(viewer, 3);
  expect(asked).toHaveLength(2);

  // Another quality later in the playback asks without HEVC too.
  await revealControls(viewer);
  await viewer.getByRole("button", { name: TRACKS }).click();
  await panel.getByRole("radio", { name: "480p" }).click();
  await expect.poll(() => answered()[2]).toBe("h264");

  expect(asked[2]?.codecs).not.toContain("hevc");
  expect(asked).toHaveLength(3);
  await viewer.context().close();
});

test("a seek while the player tries another way plays from where the seek went", async ({
  browser,
}) => {
  if (stack === null) return;

  const viewer = await signedInPage(browser, owner.person);
  const late = Promise.withResolvers<void>();
  const asked = await askForHevcFirst(viewer, late.promise);

  await viewer.context().addInitScript(listHevc);
  await viewer.goto(moviesPath(`/watch/${titleId(MOVIES.remux)}?start=0`));

  // HEVC fails to buffer, and the player asks again without it; that answer waits.
  await expect.poll(() => asked.length, { timeout: 60_000 }).toBe(2);
  await expect(viewer.getByText("Trying another way to play")).toBeVisible();

  const from = asked[1]?.startSeconds ?? 0;

  await viewer.keyboard.press("l");
  await expect(viewer.getByText(`Resuming at ${formatTimecode(from + 10)}`)).toBeVisible();
  late.resolve();

  // The answer for where the player was goes unused: it asks from 10 s on and plays there.
  await expect.poll(() => asked.length).toBe(3);
  expect(asked[2]?.startSeconds ?? Number.NaN).toBeCloseTo(from + 10, 0);
  expect(asked[2]?.codecs).not.toContain("hevc");
  await expectPlayingPast(viewer, from + 10);
  expect((await videoState(viewer)).currentTime).toBeLessThan(from + 20);
  await viewer.context().close();
});

// The picker test leaves `page` playing the direct film from its start, and it plays on through
// the tests after it. The film's title page offers the Play this test presses, not Resume, only
// once that playback passes 90% and the film counts as watched.
test("another title started while the player tries another way plays, and the late answer is stopped unused", async ({
  browser,
}) => {
  if (stack === null) return;

  const viewer = await signedInPage(browser, owner.person);
  const late = Promise.withResolvers<void>();
  const asked = await askForHevcFirst(viewer, late.promise);
  const requested: Array<{ readonly url: string; readonly body: string | null }> = [];

  viewer.on("request", (request) =>
    requested.push({ url: request.url(), body: request.postData() }),
  );
  await viewer.context().addInitScript(listHevc);
  await viewer.goto(moviesPath(`/watch/${titleId(MOVIES.remux)}?start=0`));
  await expect.poll(() => asked.length, { timeout: 60_000 }).toBe(2);
  await expect(viewer.getByText("Trying another way to play")).toBeVisible();

  // Leave and start another title in the same page while that answer waits.
  await viewer.getByText("Back to details", { exact: true }).click();
  await expect(viewer).toHaveURL(new RegExp(`/title/${titleId(MOVIES.remux)}$`, "u"));
  await viewer
    .getByRole("navigation", { name: "Sections" })
    .getByRole("link", { name: "Movies" })
    .click();
  await viewer.getByRole("link", { name: MOVIES.direct }).first().click();
  await expect(viewer).toHaveURL(new RegExp(`/title/${titleId(MOVIES.direct)}`, "u"));
  await viewer.getByRole("link", { name: "Play", exact: true }).click();
  await expect(viewer).toHaveURL(new RegExp(`/watch/${titleId(MOVIES.direct)}`, "u"));
  await expect.poll(() => asked[2]?.answered?.mode).toBe("direct");
  await expectPlayingPast(viewer, 0.5);

  late.resolve();
  await expect.poll(() => asked[1]?.answered?.streamId).toBeDefined();

  const stale = asked[1]?.answered?.streamId ?? "";

  // The new title plays on; the old player stops the stream it was answered and never loads it.
  await expect
    .poll(() =>
      requested.some(
        ({ url, body }) => url.endsWith(MEDIA_ROUTES.stop) && (body ?? "").includes(stale),
      ),
    )
    .toBe(true);

  const before = await videoState(viewer);

  await expectPlayingPast(viewer, before.currentTime + 1);
  await expect(viewer).toHaveURL(new RegExp(`/watch/${titleId(MOVIES.direct)}`, "u"));
  expect(requested.some(({ url }) => url.includes(`/media/hls/${stale}/`))).toBe(false);
  expect(asked).toHaveLength(3);
  await viewer.context().close();
});

test("edit a segment in the player and review it on the season", async () => {
  const [first] = episodes;

  if (first === undefined) throw new Error("The show has no episodes");

  const show = titleId(SHOW);

  await page.goto(moviesPath(`/watch/${show}?episodeId=${first}&start=0`));
  await expectPlayingPast(page, 0.5);
  await page.getByTestId("player").press("Space");
  await revealControls(page);
  await page.getByRole("button", { name: "Edit segments" }).click();

  const drawer = page.getByRole("dialog", { name: "Edit segments" });

  await drawer.getByRole("button", { name: "Add segment" }).click();
  await drawer.getByLabel("Start", { exact: true }).fill("3.251");
  await drawer.getByLabel("End", { exact: true }).fill("4");
  await expect(drawer.getByRole("button", { name: "Save segment" })).toBeDisabled();
  await drawer.getByLabel("End", { exact: true }).fill("12");
  await drawer.getByRole("button", { name: "Save segment" }).click();
  await expect(drawer.getByLabel("Start", { exact: true })).toHaveValue("00:03.251");
  await expect(drawer.getByLabel("End", { exact: true })).toHaveValue("00:12");
  await drawer.getByRole("button", { name: "Intro" }).click();

  const segmentsMenu = page.getByRole("dialog", { name: "Segments" });

  await expect(segmentsMenu.getByText("00:03.251 – 00:12")).toBeVisible();
  await segmentsMenu.getByRole("button", { name: /00:03\.251 – 00:12/u }).click();
  await drawer.getByLabel("End", { exact: true }).fill("00:13");
  await drawer.getByRole("button", { name: "Save segment" }).click();
  await expect(drawer.getByLabel("End", { exact: true })).toHaveValue("00:13");
  await drawer.getByRole("button", { name: "Intro" }).click();
  await expect(segmentsMenu.getByText("00:03.251 – 00:13")).toBeVisible();

  await page.goto(moviesPath(`/title/${show}`));
  await page.getByRole("button", { name: "Review segments" }).click();

  const audit = page.getByRole("dialog", { name: "Season 1 segments" });

  await expect(audit.getByText("00:03.251 – 00:13", { exact: false })).toBeVisible();
  await expect(audit.getByRole("link").first()).toHaveAttribute("href", /version=/u);
});
