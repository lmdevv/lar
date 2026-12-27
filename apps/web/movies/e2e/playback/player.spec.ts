import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MEDIA_ROUTES } from "@lar-media/contracts/media-playback";
import { Milliseconds } from "@lar-media/contracts/units";
import { ASK_AFTER_MS } from "@lar-media/ui/lib/leave-warning";
import { formatTimecode } from "@lar-media/ui/lib/timecode";
import { devices, expect, test } from "@playwright/test";
import type { ConsoleMessage, Page, Request, Route } from "@playwright/test";

import { loggedAbout } from "../stack/media-logs";
import type { MediaService } from "../stack/media-service";
import { NO_STACK, moviesPath, reachableStack, signedInPage } from "../stack/people";
import type { Client } from "../stack/people";
import {
  HAVE_CURRENT_DATA,
  capture,
  chooseSpeed,
  clickScrubber,
  commandMenu,
  expectPlayingPast,
  expectPositionNear,
  holdKey,
  holdSegments,
  leaveDialog,
  leaveWithEscape,
  revealControls,
  videoState,
} from "./playback-stack";
import {
  markSeekAnswers,
  recordConnectionReports,
  recordStreams,
  refuseQualityCaps,
} from "./negotiated-streams";
import type { NegotiatedStream } from "./negotiated-streams";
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

let workspace = "";

let setup: PlayerStage | undefined;

let media: MediaService;

let owner: Client;

let page: Page;

let streams: ReadonlyArray<NegotiatedStream> = [];

let titleId: PlayerStage["titleId"];

let playFromStart: PlayerStage["playFromStart"];

test.beforeAll(async ({ browser }) => {
  if (stack === null) return;

  test.setTimeout(SETUP_TIMEOUT_MS);
  workspace = await mkdtemp(join(tmpdir(), "media-web-player-"));

  const films = join(workspace, "Films");

  await Promise.all(Object.values(MOVIES).map((name) => writeFilm(films, name)));
  setup = await openPlayerStage(stack, browser, workspace, [
    { name: "Playback films", folder: films },
  ]);
  ({ media, owner, page, streams, titleId, playFromStart } = setup);
});

test.afterAll(async () => {
  if (stack === null) return;

  await setup?.close();
  await rm(workspace, { recursive: true, force: true });
});

const showingSubtitle = () =>
  page.getByTestId("player-video").evaluate((element) => {
    if (!(element instanceof HTMLVideoElement)) return null;

    const track = Array.from(element.textTracks).find((each) => each.mode !== "disabled");

    return track === undefined ? null : { label: track.label, cues: track.cues?.length ?? 0 };
  });

const CONGESTED_SEGMENT_DELAY_MS = 4_000;

/** About 0.4 Mb/s: under the rate of the 720p clip the Auto case plays. */
const SLOW_LINK_BYTES_PER_SECOND = 50_000;

const HLS_PLAYLIST = /\/media\/hls\/([^/]+)\/\d+\/index\.m3u8/u;

const HLS_SEGMENT = /\/media\/hls\/([^/]+)\/\d+\/(\d+)\.m4s/u;

const PROBE_RESUME_MS = Milliseconds.make(10_500);

/**
 * How far short of a start segment's buffered end the stream resumes. Chrome finds the frame
 * there but can't finish the seek without the next segment, which is where a pause lost it.
 */
const EDGE_MARGIN_MS = 25;

/** How far short of its buffered end a stalled element may stop: about two frames at 12 fps. */
const STALLED_SHORT_OF_EDGE_SECONDS = 0.2;

const EDGE_WINDOW_SECONDS = 0.05;

const BUSY_MAIN_THREAD_MS = 250;

interface PlannedSegment {
  readonly index: number;
  readonly start: number;
  readonly end: number;
}

const segmentHolding = (playlist: string, seconds: number): PlannedSegment | undefined => {
  const durations = playlist
    .split("\n")
    .filter((line) => line.startsWith("#EXTINF:"))
    .map((line) => Number.parseFloat(line.slice("#EXTINF:".length)));

  let start = 0;

  for (const [index, duration] of durations.entries()) {
    const end = start + duration;

    if (seconds < end) return { index, start, end };
    start = end;
  }

  return undefined;
};

const bufferedEnd = (target: Page, seconds: number) =>
  target.getByTestId("player-video").evaluate((element, at) => {
    if (!(element instanceof HTMLVideoElement)) throw new Error("The player is not a video");

    const ranges = Array.from({ length: element.buffered.length }, (_, index) => ({
      start: element.buffered.start(index),
      end: element.buffered.end(index),
    }));

    return ranges.find((range) => range.start <= at && at < range.end)?.end ?? null;
  }, seconds);

const SEEK_FRACTION = 0.8;

const PAST_THE_HELD_SEGMENTS_SECONDS = 100;

const DRIFT_SAMPLED_PAST_SECONDS = 12;

const latestWebTimeline = async () => {
  const [session] = await owner.media.run("diagnostics.sessions", {});

  if (session === undefined || session.platform !== "web") return null;

  return owner.media.run("diagnostics.playback", { sessionId: session.sessionId });
};

const activeRung = (target: Page) => target.getByRole("status", { name: "Playback mode" });

test("a direct file plays, answers the keyboard, and lands in Continue watching", async () => {
  await playFromStart(MOVIES.direct, "direct");

  const player = page.getByTestId("player");

  const at = (await videoState(page)).currentTime;

  await player.press("l");
  await expectPositionNear(page, at + 10, 1.5);
  await player.press("ArrowRight");
  await expectPositionNear(page, at + 15, 1.5);
  await player.press("j");
  await expectPositionNear(page, at + 5, 1.5);
  await player.press("ArrowLeft");
  await expectPositionNear(page, at, 1.5);

  const quick = await page.getByTestId("player-video").evaluate((element) => {
    if (!(element instanceof HTMLVideoElement)) throw new Error("The player is not a video");

    const before = element.currentTime;

    for (const key of ["l", "l"]) window.dispatchEvent(new KeyboardEvent("keydown", { key }));

    return element.currentTime - before;
  });

  expect(quick).toBeCloseTo(20, 1);
  await player.press("j");
  await expectPositionNear(page, at + 10, 1.5);
  await player.press("j");
  await expectPositionNear(page, at, 1.5);

  await player.press("k");
  await expect.poll(async () => (await videoState(page)).paused).toBe(true);
  await player.press(" ");
  await expect.poll(async () => (await videoState(page)).paused).toBe(false);

  await player.press("ArrowDown");
  await expect.poll(async () => (await videoState(page)).volume).toBeCloseTo(0.9, 2);
  await player.press("ArrowUp");
  await expect.poll(async () => (await videoState(page)).volume).toBeCloseTo(1, 2);
  await player.press("m");
  await expect.poll(async () => (await videoState(page)).muted).toBe(true);
  await player.press("m");
  await expect.poll(async () => (await videoState(page)).muted).toBe(false);

  await revealControls(page);
  await capture(page, "07-01-playing");
  await page.getByRole("button", { name: "Stream info" }).click();
  await expect(activeRung(page)).toHaveText("Direct");
  await page.getByRole("button", { name: "Close stream info" }).click();

  await player.press("l");
  await player.press("l");
  await expectPlayingPast(page, 21);
  await leaveWithEscape(page);
  await expect(page).toHaveURL(new RegExp(`/title/${titleId(MOVIES.direct)}$`, "u"));

  await page.getByRole("link", { name: "Lar Movies home" }).click();

  const row = page.getByRole("region", { name: /^Continue watching/u });

  await expect(row).toContainText(MOVIES.direct);
});

test("the resume prompt resumes where the person stopped, or starts over", async () => {
  await page.goto(moviesPath(`/watch/${titleId(MOVIES.direct)}`));
  await expect(page.getByRole("heading", { name: /^Welcome back, / })).toBeVisible();

  const resume = page.getByRole("button", { name: /^Resume from 0:2\d$/u });

  await expect(resume).toBeVisible();
  await capture(page, "07-04-resume-prompt");
  await resume.click();
  await expectPlayingPast(page, 20);

  await page.reload();
  await page.getByRole("button", { name: "Start from beginning" }).click();
  await expectPlayingPast(page, 0.5);
  expect((await videoState(page)).currentTime).toBeLessThan(10);
});

test("subtitles show from the track popover, c opens tracks, Shift+C toggles subtitles, and another audio track renegotiates", async () => {
  await playFromStart(MOVIES.direct, "direct");
  await revealControls(page);
  await page.getByRole("button", { name: TRACKS }).click();

  const panel = page.getByRole("dialog", { name: TRACKS });

  await panel.getByRole("radio", { name: "English" }).last().click();
  await expect.poll(showingSubtitle).toEqual({ label: "English", cues: 2 });
  await capture(page, "07-02b-subtitles");
  await page.keyboard.press("Escape");
  await page.getByTestId("player").press("Shift+C");
  await expect.poll(showingSubtitle).toBeNull();
  await page.getByTestId("player").press("Shift+C");
  await expect.poll(showingSubtitle).toEqual({ label: "English", cues: 2 });
  await page.getByTestId("player").press("c");
  await expect(panel).toBeVisible();
  await page.keyboard.press("c");
  await expect(panel).toBeHidden();

  await chooseSpeed(page, 1.5);

  const before = streams.length;
  const position = (await videoState(page)).currentTime;

  await revealControls(page);
  await page.getByRole("button", { name: TRACKS }).click();
  await capture(page, "07-02-audio-and-subtitles");
  await panel.getByRole("radio", { name: "French" }).click();
  await expect.poll(() => streams.slice(before).at(-1)?.mode).toBe("remux");
  await expectPlayingPast(page, position + 1);
  await expect(page.getByTestId("player-video")).toHaveJSProperty("playbackRate", 1.5);
  await expect(panel.getByRole("radio", { name: "French" })).toBeChecked();

  const streamId = streams.at(-1)?.streamId;

  if (streamId === undefined) throw new Error("The remux has no stream id");

  const stopped = page.waitForRequest(
    (request) =>
      request.url().endsWith("/api/playback/stop") && (request.postData() ?? "").includes(streamId),
  );

  await page.keyboard.press("Escape");
  await leaveWithEscape(page);
  await stopped;
});

test("⌘K lists the player's audio, subtitles, and quality, and switches them as the track menu does", async () => {
  await playFromStart(MOVIES.direct, "direct");

  const { menu, playback } = commandMenu(page);
  const onPlayer = new RegExp(`/watch/${titleId(MOVIES.direct)}`, "u");

  await page.keyboard.press("ControlOrMeta+k");

  await Promise.all(
    [
      /^Pause/u,
      /^Back 10 seconds/u,
      /^Forward 10 seconds/u,
      /^Subtitles/u,
      /^Audio/u,
      /^Quality/u,
      /^Speed/u,
      /^Stream info/u,
      /^Full screen/u,
    ].map((name) => expect(playback.getByRole("option", { name })).toBeVisible()),
  );

  await capture(page, "07-11-command-menu-playback");

  await playback.getByRole("option", { name: /^Audio/u }).click();

  const audio = menu.getByRole("listbox", { name: "Audio" });

  await expect(audio.getByRole("option")).toHaveText([/^English/u, /^French/u]);
  await expect(audio.getByRole("option", { name: /^English/u })).toBeChecked();

  const before = streams.length;

  await audio.getByRole("option", { name: /^French/u }).click();
  await expect(menu).toBeHidden();
  await expect.poll(() => streams.slice(before).at(-1)?.mode).toBe("remux");
  await revealControls(page);
  await page.getByRole("button", { name: TRACKS }).click();
  await expect(
    page.getByRole("dialog", { name: TRACKS }).getByRole("radio", { name: "French" }),
  ).toBeChecked();
  await page.keyboard.press("Escape");

  await page.keyboard.press("ControlOrMeta+k");
  await playback.getByRole("option", { name: /^Subtitles/u }).click();

  const subtitles = menu.getByRole("listbox", { name: "Subtitles" });

  await expect(subtitles.getByRole("option")).toHaveText(["Off", "English"]);
  await expect(subtitles.getByRole("option", { name: "Off" })).toBeChecked();
  await subtitles.getByRole("option", { name: "English" }).click();
  await expect.poll(showingSubtitle).toEqual({ label: "English", cues: 2 });

  await page.keyboard.press("ControlOrMeta+k");
  await playback.getByRole("option", { name: /^Quality/u }).click();
  await expect(
    menu.getByRole("listbox", { name: "Quality" }).getByRole("option", { name: "Auto" }),
  ).toBeChecked();
  await page.keyboard.press("Escape");
  await expect(playback).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(leaveDialog(page)).toBeHidden();
  await expect(page).toHaveURL(onPlayer);

  await page.getByTestId("player").press("f");
  await expect
    .poll(() => page.evaluate(() => document.fullscreenElement?.getAttribute("data-testid")))
    .toBe("player");
  await page.keyboard.press("ControlOrMeta+k");
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          document.fullscreenElement?.contains(
            document.querySelector('[data-slot="command-menu"]'),
          ) ?? false,
      ),
    )
    .toBe(true);

  const search = menu.getByRole("combobox");

  await expect(search).toBeFocused();
  await page.evaluate(() => document.exitFullscreen());
  await expect.poll(() => page.evaluate(() => document.fullscreenElement === null)).toBe(true);
  await expect(playback).toBeVisible();
  await expect(search).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(leaveDialog(page)).toBeHidden();

  await page.getByTestId("player").press("f");
  await expect
    .poll(() => page.evaluate(() => document.fullscreenElement?.getAttribute("data-testid")))
    .toBe("player");
  await page.keyboard.press("ControlOrMeta+k");
  await playback.getByRole("option", { name: /^Pause/u }).click();
  await expect.poll(async () => (await videoState(page)).paused).toBe(true);

  await page.getByTestId("player").press("Escape");
  await expect.poll(() => page.evaluate(() => document.fullscreenElement === null)).toBe(true);
  await expect(leaveDialog(page)).toBeHidden();
  await expect(page).toHaveURL(onPlayer);

  await leaveWithEscape(page);
  await expect(page.getByRole("heading", { name: MOVIES.direct, level: 1 })).toBeVisible();
  await page.keyboard.press("ControlOrMeta+k");
  await expect(menu).toBeVisible();
  await expect(playback).toHaveCount(0);
  await expect(menu.getByRole("option", { name: /^Audio/u })).toHaveCount(0);
  await page.keyboard.press("Escape");
});

test("Escape asks before leaving: open layers close first, Stay plays on, Leave goes back", async () => {
  await playFromStart(MOVIES.remux, "remux");

  const player = page.getByTestId("player");
  const leave = leaveDialog(page);
  const stay = leave.getByRole("button", { name: "Stay" });
  const onPlayer = new RegExp(`/watch/${titleId(MOVIES.remux)}`, "u");
  const paused = async () => (await videoState(page)).paused;

  await player.press("Escape");
  await expect(leave).toBeVisible();
  await expect(stay).toBeFocused();
  await expect.poll(paused).toBe(true);
  await expect(leave).toHaveCSS("opacity", "1");
  await capture(page, "07-12-leave-playback");
  await page.keyboard.press("ControlOrMeta+k");
  await page.waitForTimeout(500);
  await expect(commandMenu(page).menu).toBeHidden();
  await expect(stay).toBeFocused();
  await leave.getByRole("heading", { name: "Leave playback?" }).click();
  expect(await leave.evaluate((element) => element.contains(document.activeElement))).toBe(true);
  await page.keyboard.press("Escape");
  await expect(leave).toBeHidden();
  await expect(player).toBeFocused();
  await expect.poll(paused).toBe(false);

  const streamInfo = page.getByRole("button", { name: "Stream info" });

  await revealControls(page);
  await streamInfo.focus();
  await page.keyboard.press("Escape");
  await expect(stay).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(leave).toBeHidden();
  await expect(streamInfo).toBeFocused();

  await player.press("Escape");
  await stay.click();
  await expect(leave).toBeHidden();
  await expect.poll(paused).toBe(false);
  await player.press("Escape");
  await expect(leave).toBeVisible();
  await page.mouse.click(8, 8);
  await expect(leave).toBeHidden();
  await expect.poll(paused).toBe(false);

  await player.press("k");
  await expect.poll(paused).toBe(true);
  await player.press("Escape");
  await stay.click();
  await expect(leave).toBeHidden();
  await page.waitForTimeout(500);
  expect(await paused()).toBe(true);
  await player.press("k");
  await expect.poll(paused).toBe(false);

  const panel = page.getByRole("dialog", { name: TRACKS });

  await revealControls(page);
  await page.getByRole("button", { name: TRACKS }).click();
  await expect(panel).toBeVisible();

  await holdKey(page, "Escape", 4);
  await expect(panel).toBeHidden();
  await expect(leave).toBeHidden();

  const { menu } = commandMenu(page);

  await page.keyboard.press("ControlOrMeta+k");
  await expect(menu).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(leave).toBeHidden();

  const info = page.getByRole("region", { name: "Stream info" });

  await revealControls(page);
  await page.getByRole("button", { name: "Stream info" }).click();
  await expect(info).toBeVisible();
  await player.press("Escape");
  await expect(info).toBeHidden();
  await expect(leave).toBeHidden();
  await expect(page).toHaveURL(onPlayer);
  await expect.poll(paused).toBe(false);

  await player.focus();

  await holdKey(page, "Escape", 4);
  await expect(leave).toBeVisible();
  await page.waitForTimeout(500);
  await expect(leave).toBeVisible();

  const stops: Array<string> = [];

  const onRequest = (request: Request) => {
    if (request.url().endsWith(MEDIA_ROUTES.stop)) stops.push(request.url());
  };

  page.on("request", onRequest);
  await page.keyboard.press("Tab");
  await expect(leave.getByRole("button", { name: "Leave", exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`/title/${titleId(MOVIES.remux)}$`, "u"));
  await page.waitForTimeout(1_000);
  page.off("request", onRequest);
  expect(stops).toHaveLength(1);

  await playFromStart(MOVIES.remux, "remux");
  await revealControls(page);
  await page.getByRole("button", { name: "Back to details" }).click();
  await expect(page).toHaveURL(new RegExp(`/title/${titleId(MOVIES.remux)}$`, "u"));
  await expect(leave).toHaveCount(0);
});

test("a picture subtitle burns into a transcode and back out; a lower quality transcodes down", async () => {
  await playFromStart(MOVIES.pictures, "remux");

  const panel = page.getByRole("dialog", { name: TRACKS });

  const openPanel = async () => {
    if (await panel.isVisible()) return;
    await revealControls(page);
    await page.getByRole("button", { name: TRACKS }).click();
  };

  const choose = async (name: string) => {
    await openPanel();
    await panel.getByRole("radio", { name }).last().click();
  };

  await openPanel();
  await capture(page, "07-08-tracks-and-quality");

  let before = streams.length;

  await choose("English");
  await expect.poll(() => streams.slice(before).at(-1)?.mode).toBe("transcode-software");
  expect(streams.at(-1)?.burnedInSubtitle).toMatch(/^e\d+$/u);
  await expectPlayingPast(page, 1);

  before = streams.length;
  await choose("Off");
  await expect
    .poll(() => streams.slice(before).at(-1))
    .toMatchObject({ mode: "remux", burnedInSubtitle: undefined });

  before = streams.length;
  await choose("480p");
  await expect
    .poll(() => streams.slice(before).at(-1))
    .toMatchObject({ mode: "transcode-software", height: 480 });
  await expectPlayingPast(page, 1);

  const leaving = streams.at(-1)?.streamId ?? "";

  before = streams.length;
  await page.reload();
  // A reload unmounts nothing, so the player stops its stream as the page goes away; otherwise the
  // transcode keeps one of the service's slots until its idle release. The page reports no request
  // it sends while it unloads, so the service's log shows the stop.
  await expect
    .poll(() =>
      loggedAbout(media, "Stream.ended", leaving).map(({ annotations }) => annotations["reason"]),
    )
    .toEqual(["stopped"]);
  await expect.poll(() => streams.slice(before).at(-1)?.height).toBe(480);
  await expectPlayingPast(page, 0.5);
  await openPanel();
  await expect(panel.getByRole("radio", { name: "480p" })).toBeChecked();

  before = streams.length;
  await choose("Auto");
  await expect.poll(() => streams.slice(before).at(-1)?.mode).toBe("remux");
});

test("a page back from the back-forward cache plays on from where it left, at its quality", async ({
  baseURL,
  playwright,
}) => {
  if (baseURL === undefined) throw new Error("The player suite runs at a baseURL");

  const executablePath = process.env["E2E_CHROMIUM"];

  // Playwright turns the back-forward cache off, and its headless shell has none; a full Chromium
  // launched without that switch keeps pages in it.
  const cached = await playwright.chromium.launch({
    ...(executablePath === undefined || executablePath === ""
      ? { channel: "chromium" }
      : { executablePath }),
    ignoreDefaultArgs: ["--disable-back-forward-cache"],
  });

  try {
    const viewer = await signedInPage(cached, owner.person, {
      ...devices["Desktop Chrome"],
      baseURL,
    });

    const viewerStreams = recordStreams(viewer);

    await viewer.addInitScript(() => {
      addEventListener("pageshow", (event) => {
        if (event.persisted) document.documentElement.dataset["restored"] = "true";
      });
    });
    await viewer.goto(moviesPath(`/watch/${titleId(MOVIES.pictures)}?start=0`));
    await expectPlayingPast(viewer, 0.5);
    await revealControls(viewer);
    await viewer.getByRole("button", { name: TRACKS }).click();
    await viewer
      .getByRole("dialog", { name: TRACKS })
      .getByRole("radio", { name: "480p" })
      .last()
      .click();
    await expect
      .poll(() => viewerStreams.at(-1))
      .toMatchObject({ mode: "transcode-software", height: 480 });
    await expectPlayingPast(viewer, 3);

    const leaving = viewerStreams.at(-1)?.streamId ?? "";
    const leftAt = (await videoState(viewer)).currentTime;
    const before = viewerStreams.length;

    // Chromium evicts cached pages on BroadcastChannel messages. An inert destination keeps
    // another app document's auth-store broadcasts out of this cache-restore test.
    await viewer.goto("about:blank");
    // The page in the cache keeps no transcode slot.
    await expect
      .poll(() =>
        loggedAbout(media, "Stream.ended", leaving).map(({ annotations }) => annotations["reason"]),
      )
      .toEqual(["stopped"]);

    const negotiated = viewer.waitForRequest((request) =>
      request.url().endsWith(MEDIA_ROUTES.negotiate),
    );

    await viewer.goBack({ waitUntil: "commit" });
    await expect(viewer.locator("html")).toHaveAttribute("data-restored", "true");
    const startSeconds = /"startSeconds":([\d.]+)/u.exec((await negotiated).postData() ?? "")?.[1];

    expect(Number(startSeconds)).toBeGreaterThanOrEqual(leftAt);
    await expect
      .poll(() => viewerStreams.slice(before).at(-1))
      .toMatchObject({ mode: "transcode-software", height: 480 });
    expect(viewerStreams.slice(before).map((stream) => stream.streamId)).not.toContain(leaving);
    await expectPlayingPast(viewer, leftAt + 1);

    const restored = viewerStreams.at(-1)?.streamId ?? "";

    // Closing the browser hides no page, so the restored stream would keep a transcode slot into
    // the tests after this one until its idle release.
    await viewer.goto("about:blank");
    await expect
      .poll(() =>
        loggedAbout(media, "Stream.ended", restored).map(
          ({ annotations }) => annotations["reason"],
        ),
      )
      .toEqual(["stopped"]);
  } finally {
    await cached.close();
  }
});

test("closing the page while a film plays never asks, though its position waits for the server", async ({
  browser,
}) => {
  const viewer = await signedInPage(browser, owner.person);
  const holding = { from: Number.POSITIVE_INFINITY, report: Number.POSITIVE_INFINITY };

  await viewer.routeWebSocket("**/api/*/sync", (socket) => {
    const server = socket.connectToServer();

    socket.onMessage((message) => {
      if (Date.now() < holding.from) {
        server.send(message);
      } else if (message.includes('"udfPath":"movies/play:report"')) {
        holding.report = Math.min(holding.report, Date.now());
      }
    });
  });
  await viewer.goto(moviesPath(`/watch/${titleId(MOVIES.direct)}?start=0`));
  await expectPlayingPast(viewer, 0.5);

  holding.from = Date.now();
  // The browser asks only on a page the person used; the skip also has the player report.
  await viewer.getByTestId("player").press("l");
  await expect
    .poll(() => Date.now() - holding.report, { timeout: 30_000 })
    .toBeGreaterThan(ASK_AFTER_MS);
  expect((await videoState(viewer)).paused).toBe(false);

  let asked = false;

  viewer.on("dialog", (dialog) => {
    asked = true;
    void dialog.accept();
  });

  const closed = viewer.waitForEvent("close");

  await viewer.close({ runBeforeUnload: true });
  await closed;
  expect(asked).toBe(false);
  await viewer.context().close();
});

test("pausing while a stream moves to where it resumes keeps the position", async () => {
  // The player stops its stream once the title page replaces it. A page load that starts before
  // then can lose that stop, and the stream keeps one of the service's transcode slots until its
  // idle release, so leaving waits for the stop before the next resume loads the player again.
  const leavePlayer = async () => {
    const leaving = streams.at(-1)?.streamId ?? "";

    await leaveWithEscape(page);
    await expect
      .poll(() =>
        loggedAbout(media, "Stream.ended", leaving).map(({ annotations }) => annotations["reason"]),
      )
      .toEqual(["stopped"]);
  };

  await playFromStart(MOVIES.pictures, "remux");

  const { menu, playback } = commandMenu(page);

  const chooseQuality = async (name: RegExp) => {
    await page.keyboard.press("ControlOrMeta+k");
    await playback.getByRole("option", { name: /^Quality/u }).click();
    await menu.getByRole("listbox", { name: "Quality" }).getByRole("option", { name }).click();
  };

  let before = streams.length;

  await chooseQuality(/^480p/u);
  await expect
    .poll(() => streams.slice(before).at(-1))
    .toMatchObject({ mode: "transcode-software", height: 480 });
  await leavePlayer();

  const resumeHeld = async (positionMs: Milliseconds) => {
    const started = await owner.platform.movies.play.start({ titleId: titleId(MOVIES.pictures) });

    await owner.platform.movies.play.report({
      fileId: started.file.id,
      positionMs,
      event: "pause",
      playbackId: started.playbackId,
      startedAt: started.startedAt,
    });

    const planned = new Map<string, PlannedSegment>();

    const readPlan = async (route: Route) => {
      const response = await route.fetch();
      const body = await response.text();
      const streamId = HLS_PLAYLIST.exec(route.request().url())?.[1];
      const segment = segmentHolding(body, positionMs / 1000);

      if (streamId !== undefined && segment !== undefined) planned.set(streamId, segment);
      await route.fulfill({ response, body });
    };

    await page.route(HLS_PLAYLIST, readPlan);

    const release = await holdSegments(page, (url) => {
      const [, streamId = "", index] = HLS_SEGMENT.exec(url.pathname) ?? [];
      const segment = planned.get(streamId);

      return index !== undefined && segment !== undefined && Number(index) > segment.index;
    });

    before = streams.length;
    await page.goto(moviesPath(`/watch/${titleId(MOVIES.pictures)}`));
    await page
      .getByRole("button", {
        name: `Resume from ${formatTimecode(positionMs / 1000)}`,
        exact: true,
      })
      .click();
    await expect
      .poll(() => streams.slice(before).at(-1))
      .toMatchObject({ mode: "transcode-software", height: 480 });

    const streamId = streams.at(-1)?.streamId ?? "";

    await expect.poll(() => planned.get(streamId)).toBeDefined();

    return {
      segment: planned.get(streamId),
      release: async () => {
        await release();
        await page.unroute(HLS_PLAYLIST, readPlan);
      },
    };
  };

  const probeAt = PROBE_RESUME_MS / 1000;
  const probe = await resumeHeld(PROBE_RESUME_MS);

  await expect
    .poll(
      async () => {
        const state = await videoState(page);
        const end = await bufferedEnd(page, probeAt);

        return (
          end !== null &&
          state.currentTime > end - STALLED_SHORT_OF_EDGE_SECONDS &&
          state.readyState <= HAVE_CURRENT_DATA
        );
      },
      { timeout: 30_000 },
    )
    .toBe(true);

  const edge = await bufferedEnd(page, probeAt);

  if (edge === null || probe.segment === undefined) throw new Error("The probe never buffered");
  expect(edge, `${probeAt}s resumed into ${JSON.stringify(probe.segment)}`).toBeGreaterThan(
    probe.segment.start,
  );

  await leavePlayer();
  await probe.release();

  const target = Milliseconds.make(Math.round(edge * 1000) - EDGE_MARGIN_MS);
  const start = target / 1000;
  const resumed = await resumeHeld(target);
  const video = page.getByTestId("player-video");

  expect(resumed.segment, "the stream resumes into the probed segment").toEqual(probe.segment);
  await expect.poll(() => bufferedEnd(page, start)).not.toBeNull();

  const held = await bufferedEnd(page, start);

  if (held === null) throw new Error(`The buffer dropped ${start}s`);

  // What makes the pause land at 0 on its own: the element holds the target's frame but too little
  // after it to finish the seek. A target with nothing buffered seeks correctly through a pause.
  expect(held, `resumed at ${start}s, buffered to ${held}s, probed to ${edge}s`).toBeCloseTo(
    edge,
    2,
  );
  expect(held - start).toBeGreaterThan(0);
  expect(held - start).toBeLessThanOrEqual(EDGE_WINDOW_SECONDS);
  expect(
    await video.evaluate((element) => element instanceof HTMLVideoElement && element.seeking),
  ).toBe(true);
  expect((await videoState(page)).currentTime).toBeCloseTo(start, 3);

  await video.evaluate((element) => {
    element.addEventListener(
      "pause",
      () => {
        if (!(element instanceof HTMLVideoElement)) return;
        element.dataset["pausedSeeking"] = String(element.seeking);
        element.dataset["pausedReadyState"] = String(element.readyState);
      },
      { once: true },
    );
  });
  await page.getByTestId("player").press("k");

  const pausedWith = () =>
    video.evaluate((element) =>
      element instanceof HTMLVideoElement
        ? {
            seeking: element.dataset["pausedSeeking"],
            readyState: Number(element.dataset["pausedReadyState"]),
          }
        : null,
    );

  await expect.poll(async () => (await pausedWith())?.seeking).toBe("true");
  expect((await pausedWith())?.readyState).toBeLessThan(HAVE_CURRENT_DATA);
  await resumed.release();
  await expect
    .poll(async () => {
      const state = await videoState(page);

      return state.paused && state.readyState >= HAVE_CURRENT_DATA;
    })
    .toBe(true);
  await expectPositionNear(page, start, 0.1);
  await page.waitForTimeout(1_000);
  expect(Math.abs((await videoState(page)).currentTime - start)).toBeLessThan(0.1);

  await leavePlayer();

  const busy = await resumeHeld(target);

  expect(busy.segment, "the stream resumes into the probed segment").toEqual(probe.segment);
  await expect.poll(() => bufferedEnd(page, start)).not.toBeNull();
  expect(
    await video.evaluate((element) => element instanceof HTMLVideoElement && element.seeking),
  ).toBe(true);

  const heldAgain = await bufferedEnd(page, start);

  if (heldAgain === null) throw new Error(`The buffer dropped ${start}s`);

  await video.evaluate(
    (element, { heldEnd, busyMs }) => {
      if (!(element instanceof HTMLVideoElement)) return;

      const rateAfterPause = element.playbackRate;

      element.playbackRate = 0;

      const ends = () =>
        Array.from({ length: element.buffered.length }, (_, index) => element.buffered.end(index));

      const watch = window.setInterval(() => {
        if (!ends().some((end) => end > heldEnd)) return;

        window.clearInterval(watch);

        const until = performance.now() + busyMs;

        while (performance.now() < until);
        element.pause();
      }, 0);

      // Capture on the document runs before the player's own listener on the element.
      document.addEventListener(
        "pause",
        () => {
          element.dataset["pausedSeeking"] = String(element.seeking);
          element.dataset["pausedAt"] = String(element.currentTime);
          element.playbackRate = rateAfterPause;
        },
        { capture: true, once: true },
      );
    },
    { heldEnd: heldAgain, busyMs: BUSY_MAIN_THREAD_MS },
  );
  await busy.release();

  const pausedAfterLanding = () =>
    video.evaluate((element) =>
      element instanceof HTMLVideoElement
        ? { seeking: element.dataset["pausedSeeking"], at: element.dataset["pausedAt"] }
        : null,
    );

  // Chrome may lose the seek at 0 before the pause dispatches, which the player must undo, or
  // finish it at the target first. Which one happens depends on the runner's load, so the test
  // asserts the outcome either way and records which it saw.
  await expect.poll(async () => (await pausedAfterLanding())?.seeking).toBeDefined();

  const landed = await pausedAfterLanding();

  test.info().annotations.push({
    type: "pause after landing",
    description: `seeking ${String(landed?.seeking)} at ${String(landed?.at)}s`,
  });
  await expect
    .poll(async () => {
      const state = await videoState(page);

      return state.paused && state.readyState >= HAVE_CURRENT_DATA;
    })
    .toBe(true);
  await expectPositionNear(page, start, 0.1);
  await page.waitForTimeout(1_000);
  expect(Math.abs((await videoState(page)).currentTime - start)).toBeLessThan(0.1);

  await video.evaluate((element) => {
    if (!(element instanceof HTMLVideoElement)) return;

    element.dataset["lowest"] = String(element.currentTime);
    element.addEventListener("timeupdate", () => {
      element.dataset["lowest"] = String(
        Math.min(Number(element.dataset["lowest"]), element.currentTime),
      );
    });
  });
  await page.getByTestId("player").press("k");
  await expectPlayingPast(page, start + 1);
  expect(
    await video.evaluate((element) => Number(element.dataset["lowest"])),
    "playback goes on from where it resumed",
  ).toBeGreaterThan(start - 0.1);

  before = streams.length;
  await chooseQuality(/^Auto/u);
  await expect.poll(() => streams.slice(before).at(-1)?.mode).toBe("remux");
});

test("a quality the media service cannot encode now gives way to the stream that plays", async () => {
  const panel = page.getByRole("dialog", { name: TRACKS });

  const openPanel = async () => {
    if (await panel.isVisible()) return;
    await revealControls(page);
    await page.getByRole("button", { name: TRACKS }).click();
  };

  await refuseQualityCaps(page, 1_000);
  await playFromStart(MOVIES.pictures, "remux");
  await openPanel();
  await panel.getByRole("radio", { name: "720p" }).click();
  await openPanel();
  await panel.getByRole("radio", { name: "480p" }).click();

  await expect
    .poll(async () => {
      await openPanel();

      return panel.getByRole("radio", { name: "Auto" }).isChecked();
    })
    .toBe(true);
  await expectPlayingPast(page, 1);

  await page.unroute(`**${MEDIA_ROUTES.negotiate}`);
  await openPanel();
  await panel.getByRole("radio", { name: "480p" }).click();
  await expect.poll(() => streams.at(-1)?.height).toBe(480);
  await refuseQualityCaps(page);

  const before = streams.length;

  await page.reload();
  await expect.poll(() => streams.slice(before).at(-1)?.mode).toBe("remux");
  await expectPlayingPast(page, 0.5);
  await openPanel();
  await expect(panel.getByRole("radio", { name: "Auto" })).toBeChecked();
  await page.unroute(`**${MEDIA_ROUTES.negotiate}`);
});

test("the playback timeline splits startup by stage, names the audio, and samples drift", async () => {
  await playFromStart(MOVIES.remux, "remux");
  await expectPlayingPast(page, DRIFT_SAMPLED_PAST_SECONDS, 45_000);
  await leaveWithEscape(page);

  await expect
    .poll(async () => (await latestWebTimeline())?.drift.status ?? null, { timeout: 30_000 })
    .toBe("measured");

  const diagnostics = await latestWebTimeline();
  const entries = diagnostics?.entries ?? [];

  const startups = entries.filter((entry) => entry.kind === "startup");

  const stages = startups.flatMap((entry) =>
    entry.details["startupMs"] !== undefined
      ? [
          ["negotiatedMs", "manifestLoadedMs", "firstFragmentMs", "firstFrameMs"].map((stage) =>
            Number(entry.details[stage]),
          ),
        ]
      : [],
  );

  const [negotiated = NaN, manifest = NaN, fragment = NaN, frame = NaN] = stages[0] ?? [];

  expect(stages, "one startup with every stage").toHaveLength(1);
  expect(negotiated).toBeGreaterThan(0);
  expect(manifest).toBeGreaterThanOrEqual(negotiated);
  expect(fragment).toBeGreaterThanOrEqual(manifest);
  expect(frame).toBeGreaterThanOrEqual(fragment);
  expect(startups, "one entry per startup").toHaveLength(1);
  expect(startups[0]?.details["segmentLoads"], "the first segment loads").toEqual(
    expect.arrayContaining([expect.objectContaining({ index: 0 })]),
  );
  expect(
    entries.find((entry) => entry.kind === "player-attached")?.details["audioCodec"],
  ).toBeTruthy();
  expect(diagnostics?.drift).toMatchObject({
    status: "measured",
    method: "video-frame-vs-media-clock",
  });
});

test("a stall while segments are held back reaches the playback timeline", async () => {
  await playFromStart(MOVIES.remux, "remux");

  const segments = /\/media\/hls\/[^/]+\/\d+\/\d+\.m4s/u;

  await page.route(segments, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, CONGESTED_SEGMENT_DELAY_MS));
    // hls.js may give up on a held request meanwhile, which leaves nothing to continue.
    await route.continue().catch(() => undefined);
  });

  await clickScrubber(page, SEEK_FRACTION);
  await expectPlayingPast(page, PAST_THE_HELD_SEGMENTS_SECONDS, 45_000);
  await page.unroute(segments);

  await expect
    .poll(async () => (await latestWebTimeline())?.entries.map((entry) => entry.kind) ?? [], {
      timeout: 30_000,
    })
    .toEqual(
      expect.arrayContaining([
        "stream-started",
        "player-attached",
        "buffering-started",
        "buffering-ended",
        "slow-fragment",
      ]),
    );

  const diagnostics = await latestWebTimeline();

  const stalls = (diagnostics?.entries ?? []).flatMap((entry) =>
    entry.kind === "buffering-ended" ? [Number(entry.details["stalledMs"])] : [],
  );

  expect(diagnostics?.platform).toBe("web");
  expect(diagnostics?.drift.status).toBe("not-measured");
  expect(Math.max(...stalls)).toBeGreaterThanOrEqual(3_000);
});

test("on Auto, a link too slow for the stream leads to a lower one, and the quality menu says so", async () => {
  const panel = page.getByRole("dialog", { name: TRACKS });

  // Play once at full speed, so the player's modules are loaded and the next start is a route
  // change in this page, not a load the throttled link would slow.
  await playFromStart(MOVIES.pictures, "remux");
  await leaveWithEscape(page);
  await expect(page).toHaveURL(new RegExp(`/title/${titleId(MOVIES.pictures)}$`, "u"));

  const reports = recordConnectionReports(page);
  const before = streams.length;
  const cdp = await page.context().newCDPSession(page);

  // Answers start at once and their bytes arrive slowly, as over a link slower than the stream.
  await cdp.send("Network.emulateNetworkConditions", {
    offline: false,
    latency: 0,
    downloadThroughput: SLOW_LINK_BYTES_PER_SECOND,
    uploadThroughput: -1,
  });
  await page.getByRole("link", { name: "Play from start" }).click();
  await expect
    .poll(() => reports.some((report) => report?.stalled === true), { timeout: 45_000 })
    .toBe(true);
  await cdp.send("Network.emulateNetworkConditions", {
    offline: false,
    latency: 0,
    downloadThroughput: -1,
    uploadThroughput: -1,
  });
  await cdp.detach();
  await expect
    .poll(() => streams.slice(before).at(-1), { timeout: 30_000 })
    .toMatchObject({ mode: "transcode-software", height: 480 });
  await expectPlayingPast(page, 6, 30_000);

  expect(reports).toEqual([{ stalled: false }, { stalled: true }]);

  await revealControls(page);
  await page.getByRole("button", { name: TRACKS }).click();
  await expect(panel.getByRole("radio", { name: "Auto · 480p" })).toBeChecked();
});

test("AC-3 audio is converted while the video is copied", async () => {
  await playFromStart(MOVIES.audio, "audio-transcode");
  await revealControls(page);
  await page.getByRole("button", { name: "Stream info" }).click();
  await expect(activeRung(page)).toHaveText("Remux");
  await expect(page.getByRole("region", { name: "Stream info" })).toContainText("converted");
});

test("HEVC transcodes in software, and a seek past what is produced moves the stream", async () => {
  await playFromStart(MOVIES.transcode, "transcode-software");
  await revealControls(page);
  await page.getByRole("button", { name: "Stream info" }).click();
  await expect(activeRung(page)).toHaveText("Transcode");

  const info = page.getByRole("region", { name: "Stream info" });

  await expect(info).toContainText("Decode · CPU");
  await expect(info).toContainText("Encode · CPU");
  await expect(info).not.toContainText("Changed");
  await capture(page, "07-03-stream-info");
  await page.getByRole("button", { name: "Close stream info" }).click();

  const seek = page.waitForResponse((response) => response.url().endsWith("/api/playback/seek"));

  await clickScrubber(page, 0.8);
  expect((await seek).ok()).toBe(true);
  await expectPlayingPast(page, 90, 45_000);
});

/** The generation of each HLS playlist the page loaded, in order. */
const PLAYLIST_GENERATION = /\/media\/hls\/[^/]+\/(\d+)\/index\.m3u8/u;

for (const first of ["reload", "seek"] as const) {
  test(`stream info describes the generation the player loads when the ${first} answers first`, async () => {
    await playFromStart(MOVIES.long, "transcode-software");

    const loaded: Array<number> = [];
    const errors: Array<string> = [];

    const onRequest = (request: Request) => {
      const generation = PLAYLIST_GENERATION.exec(request.url())?.[1];

      if (generation !== undefined) loaded.push(Number(generation));
    };

    const onConsole = (message: ConsoleMessage) => {
      if (message.type() === "error") errors.push(message.text());
    };

    page.on("request", onRequest);
    page.on("console", onConsole);

    // Each answer names its generation twice, in two lines alike, which need keys of their own.
    const seeks = await markSeekAnswers(page);

    try {
      // The seek near the end starts a generation there, which ends the one playing: the player's
      // next segment of it answers 410, and the player reloads where it is.
      await revealControls(page);
      await clickScrubber(page, 0.8);
      await expect
        .poll(() => seeks.held.length, { message: "the seek, then the reload, asked to move" })
        .toBe(2);
      seeks.letGo();

      const [seek, reload] = seeks.held;
      const [answersFirst, answersNext] = first === "seek" ? [seek, reload] : [reload, seek];

      answersFirst?.release();
      await page.waitForTimeout(500);
      answersNext?.release();

      // Once the player plays on, stream info names the generation it loaded last.
      await expect
        .poll(async () => {
          const before = await videoState(page);

          await page.waitForTimeout(500);

          const after = await videoState(page);

          return !after.paused && after.currentTime > before.currentTime;
        })
        .toBe(true);
      await revealControls(page);
      await page.getByRole("button", { name: "Stream info" }).click();

      const info = page.getByRole("region", { name: "Stream info" });
      const playing = loaded.at(-1) ?? 0;

      const changed = info.getByText(/ · gen-\d+$/u);

      expect(playing, "the seek moved the stream to a new generation").toBeGreaterThan(1);
      await expect(changed).toHaveCount(2);
      expect(
        (await changed.allTextContents()).every((line) =>
          line.endsWith(` · gen-${String(playing)}`),
        ),
      ).toBe(true);
      expect(errors.filter((text) => text.includes("same key"))).toEqual([]);
      await page.getByRole("button", { name: "Close stream info" }).click();
    } finally {
      page.off("request", onRequest);
      page.off("console", onConsole);
      await seeks.remove();
    }
  });
}

test("hovering the volume button opens a slider that sets the level live and stays in step with mute", async () => {
  await playFromStart(MOVIES.direct, "direct");
  await revealControls(page);

  const before = streams.length;
  const mute = page.getByRole("button", { name: "Mute", exact: true });
  const unmute = page.getByRole("button", { name: "Unmute", exact: true });
  const slider = page.getByRole("slider", { name: "Volume" });
  const control = page.locator('[data-slot="volume-slider"]');

  await expect(slider).toHaveCount(0);
  await mute.hover();
  await expect(slider).toBeVisible();
  await expect(slider).toHaveAttribute("aria-valuetext", "100%");

  const box = await control.boundingBox();

  if (box === null) throw new Error("The volume slider is not on screen");

  const at = (fraction: number) => ({
    x: box.x + box.width / 2,
    y: box.y + box.height * (1 - fraction),
  });

  const start = at(1);

  await page.mouse.move(start.x, start.y, { steps: 8 });
  await page.waitForTimeout(IDLE_MS);
  await expect(slider).toBeVisible();
  expect(await controlsShown(page)).toBe(true);
  await capture(page, "07-13-volume-slider");

  await page.mouse.down();
  await page.mouse.move(at(0.6).x, at(0.6).y, { steps: 4 });
  await expect.poll(async () => (await videoState(page)).volume).toBeLessThan(0.75);
  await page.mouse.move(at(0.3).x, at(0.3).y, { steps: 4 });
  await page.mouse.up();
  await expect.poll(async () => (await videoState(page)).volume).toBeLessThan(0.4);

  const level = (await videoState(page)).volume;

  expect(level).toBeGreaterThan(0.2);
  await expect(slider).toHaveAttribute("aria-valuetext", `${String(Math.round(level * 100))}%`);

  await mute.click();
  await expect.poll(async () => (await videoState(page)).muted).toBe(true);
  await expect(slider).toHaveAttribute("aria-valuetext", "Muted");
  await unmute.click();
  await expect.poll(async () => (await videoState(page)).muted).toBe(false);
  expect((await videoState(page)).volume).toBeCloseTo(level, 2);

  await page.mouse.move(at(0.3).x, at(0.3).y);
  await page.mouse.down();
  await page.mouse.move(at(0).x, box.y + box.height + 8, { steps: 6 });
  await page.mouse.up();
  await expect(unmute).toBeVisible();
  await expect.poll(async () => (await videoState(page)).muted).toBe(true);
  await unmute.click();
  await expect.poll(async () => (await videoState(page)).volume).toBeCloseTo(level, 2);
  expect((await videoState(page)).muted).toBe(false);

  const frame = await page.getByTestId("player").boundingBox();

  if (frame === null) throw new Error("The player is not on screen");

  await page.mouse.move(frame.x + frame.width / 2, frame.y + frame.height / 3, { steps: 4 });
  await expect(slider).toHaveCount(0);
  await expect.poll(() => controlsShown(page), { timeout: IDLE_MS + 2_000 }).toBe(false);

  await revealControls(page);
  await page.getByRole("button", { name: "Forward 10 seconds" }).focus();
  await page.keyboard.press("Tab");
  await expect(mute).toBeFocused();
  await expect(slider).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(slider).toBeFocused();

  const keyed = Math.round((await videoState(page)).volume * 100);

  await page.keyboard.press("ArrowUp");
  await expect
    .poll(async () => Math.round((await videoState(page)).volume * 100))
    .toBe(Math.min(100, keyed + 1));
  await expect(slider).toHaveAttribute("aria-valuetext", `${String(Math.min(100, keyed + 1))}%`);
  await page.keyboard.press("PageDown");
  await expect
    .poll(async () => Math.round((await videoState(page)).volume * 100))
    .toBe(Math.min(100, keyed + 1) - 10);

  await page.keyboard.press("k");
  await expect.poll(async () => (await videoState(page)).paused).toBe(true);
  await page.keyboard.press("k");
  await expect.poll(async () => (await videoState(page)).paused).toBe(false);

  await page.keyboard.press("Escape");
  await expect(slider).toHaveCount(0);
  await expect(mute).toBeFocused();
  await expect(leaveDialog(page)).toBeHidden();

  expect((await videoState(page)).paused).toBe(false);
  expect(streams.length).toBe(before);
});

const SWAP_ROUNDS = 16;

// Muting swaps the icon under the pointer. If the icon took the pointer, a pointer leaving before
// the browser hovers the new icon would send its `pointerout` to the detached one and React would
// miss the leave. The hit check catches that at once; the rounds catch the race it causes.
test("the volume slider closes when the pointer leaves right after mute swaps its icon", async () => {
  await playFromStart(MOVIES.direct, "direct");
  await revealControls(page);

  const mute = page.getByRole("button", { name: "Mute", exact: true });
  const unmute = page.getByRole("button", { name: "Unmute", exact: true });
  const slider = page.getByRole("slider", { name: "Volume" });
  const frame = await page.getByTestId("player").boundingBox();

  if (frame === null) throw new Error("The player is not on screen");

  const hitsItself = await mute.evaluate((button) => {
    const { x, y, width, height } = button.getBoundingClientRect();

    return document.elementFromPoint(x + width / 2, y + height / 2) === button;
  });

  expect(hitsItself).toBe(true);

  const swapAndLeave = async (round: number): Promise<void> => {
    if (round === SWAP_ROUNDS) return;

    const button = round % 2 === 0 ? mute : unmute;

    await button.hover();
    await expect(slider).toBeVisible();
    await button.click();
    await page.mouse.move(frame.x + frame.width / 2, frame.y + frame.height / 3, { steps: 4 });
    await expect(slider).toHaveCount(0);
    await swapAndLeave(round + 1);
  };

  await swapAndLeave(0);
  expect((await videoState(page)).muted).toBe(false);
});

test("s, p, and i toggle sleep timer, picture in picture, and stream info, and hotkeyed buttons show tooltips", async () => {
  await playFromStart(MOVIES.direct, "direct");

  const player = page.getByTestId("player");
  const sleepMenu = page.getByRole("menu", { name: "Sleep timer" });
  const info = page.getByRole("region", { name: "Stream info" });
  const openHint = page.locator('[data-slot="key-hint"][data-open]');
  const anyHint = page.locator('[data-slot="key-hint"]');

  await player.press("s");
  await expect(sleepMenu).toBeVisible();
  await page.keyboard.press("s");
  await expect(sleepMenu).toBeHidden();

  await player.press("s");
  await expect(sleepMenu).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(sleepMenu).toBeHidden();
  await expect(leaveDialog(page)).toBeHidden();

  await player.press("i");
  await expect(info).toBeVisible();
  await player.press("i");
  await expect(info).toBeHidden();

  await player.press("p");
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          document.pictureInPictureElement ===
          document.querySelector('[data-testid="player-video"]'),
      ),
    )
    .toBe(true);
  await player.press("p");
  await expect
    .poll(() => page.evaluate(() => document.pictureInPictureElement === null))
    .toBe(true);

  await revealControls(page);

  const checks: ReadonlyArray<{
    readonly button: string;
    readonly label: string;
    readonly keys: ReadonlyArray<string>;
    readonly aria: string;
  }> = [
    { button: "Back to details", label: "Back to details", keys: ["Esc"], aria: "Escape" },
    { button: "Sleep timer", label: "Sleep timer", keys: ["S"], aria: "S" },
    { button: "Picture in picture", label: "Picture in picture", keys: ["P"], aria: "P" },
    { button: "Stream info", label: "Stream info", keys: ["I"], aria: "I" },
    { button: "Pause", label: "Pause", keys: ["Space", "K"], aria: "Space K" },
    { button: "Back 10 seconds", label: "Back 10 seconds", keys: ["J"], aria: "J" },
    { button: "Forward 10 seconds", label: "Forward 10 seconds", keys: ["L"], aria: "L" },
    { button: "Mute", label: "Mute", keys: ["M"], aria: "M" },
    { button: TRACKS, label: "Audio & subtitles", keys: ["C"], aria: "C" },
    { button: "Full screen", label: "Full screen", keys: ["F"], aria: "F" },
  ];

  const checkHints = async (index: number): Promise<void> => {
    const check = checks[index];

    if (check === undefined) return;

    const button = page.getByRole("button", { name: check.button, exact: true });

    await expect(button).toHaveAttribute("aria-keyshortcuts", check.aria);
    await button.hover();
    await expect(openHint).toContainText(check.label);
    await expect(openHint.locator("kbd > kbd")).toHaveText(check.keys);

    if (check.button === "Mute") {
      const [sliderBox, hintBox] = await Promise.all([
        page.getByRole("slider", { name: "Volume" }).boundingBox(),
        openHint.boundingBox(),
      ]);

      expect(sliderBox).not.toBeNull();
      expect(hintBox).not.toBeNull();

      if (sliderBox !== null && hintBox !== null) {
        const overlaps =
          hintBox.x < sliderBox.x + sliderBox.width &&
          hintBox.x + hintBox.width > sliderBox.x &&
          hintBox.y < sliderBox.y + sliderBox.height &&
          hintBox.y + hintBox.height > sliderBox.y;

        expect(overlaps).toBe(false);
      }
    }

    await checkHints(index + 1);
  };

  await checkHints(0);

  await page.mouse.move(0, 0);
  await expect(anyHint).toHaveCount(0);

  await player.press("f");
  await expect
    .poll(() => page.evaluate(() => document.fullscreenElement?.getAttribute("data-testid")))
    .toBe("player");
  await revealControls(page);
  await page.getByRole("button", { name: "Full screen", exact: true }).hover();
  await expect(openHint).toContainText("Full screen");
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          document.fullscreenElement?.contains(
            document.querySelector('[data-slot="key-hint"][data-open]'),
          ) ?? false,
      ),
    )
    .toBe(true);
  await player.press("f");
  await expect.poll(() => page.evaluate(() => document.fullscreenElement === null)).toBe(true);

  await leaveWithEscape(page);
});

test("a file gone from disk says so instead of playing", async () => {
  await rm(join(workspace, "Films", `${MOVIES.missing} (2021)`, `${MOVIES.missing} (2021).mp4`));
  await page.goto(moviesPath(`/watch/${titleId(MOVIES.missing)}?start=0`));
  await expect(page.getByRole("heading", { name: "We can't find this file" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Show missing files" })).toBeVisible();
  await capture(page, "07-09-file-missing");
});

test("a phone keeps the scrubber and leaves brightness and volume to the device", async ({
  browser,
}) => {
  if (stack === null) return;

  const handset = await signedInPage(browser, owner.person, { ...devices["iPhone 13 landscape"] });
  const phone = handset.context();

  await handset.goto(moviesPath(`/watch/${titleId(MOVIES.direct)}?start=0`));
  await expectPlayingPast(handset, 0.5);
  await handset.getByTestId("player-video").tap();
  await expect(handset.getByRole("slider", { name: "Brightness" })).toHaveCount(0);
  await expect(handset.getByRole("slider", { name: "Volume" })).toHaveCount(0);
  await expect(handset.getByRole("button", { name: "Close player" })).toBeVisible();
  await capture(handset, "07-10-ios-player");

  await handset.getByRole("button", { name: "Close player" }).tap();
  await expect(handset).toHaveURL(new RegExp(`/title/${titleId(MOVIES.direct)}$`, "u"));
  await expect(leaveDialog(handset)).toHaveCount(0);
  await phone.close();
});
