/**
 * Chromecast against the real media server. Google's Cast SDK is replaced by a
 * scripted fake (`cast-fake.ts`) installed in the browser, so the app's loader, its negotiation
 * for the device, the receiver credential the media server lends, and its commands run for real;
 * the test plays the receiver, which fetches what it is told to play.
 */
import { join } from "node:path";

import { isReceiverCredential } from "@lar-media/contracts/cast";
import { MEDIA_ROUTES, NegotiateResponse, SeekResponse } from "@lar-media/contracts/media-playback";
import { EpochMillis } from "@lar-media/contracts/units";
import { devices, expect, test } from "@playwright/test";
import { Option, Schema } from "effect";
import type { BrowserContext, Page, Request } from "@playwright/test";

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
  advanceReceiver,
  castFake,
  installCastFake,
  otherTabCasting,
  otherTabStops,
  receiver,
} from "./cast-fake";
import type { FakeReceiver } from "./cast-fake";
import {
  capture,
  chooseSpeed,
  clickScrubber,
  encodeClip,
  expectPlayingPast,
  expectPositionNear,
  makeWorkspace,
  movieNfo,
  offline,
  removePath,
  revealControls,
  videoState,
  writeText,
} from "./playback-stack";

const stack = await reachableStack();

test.skip(stack === null, NO_STACK);

test.describe.configure({ mode: "serial" });

const SETUP_TIMEOUT_MS = 240_000;

const run = Date.now().toString(36);

/** The player's tracks button and its popover. */
const TRACKS = "Audio, subtitles, and quality";

/** Plays directly on a Chromecast; has English subtitles. */
const DIRECT = "Lantern Pier";

/** H.264 in Matroska: a Chromecast plays it as remuxed fMP4 HLS. */
const REMUX = "Salt Road";

/** HEVC, which the web sender's Chromecast profile leaves out: it casts as an H.264 transcode. */
const HEVC = "Night Ferry";

/**
 * VP9 in MP4: the browser plays it as it is, a Chromecast as an H.264 transcode. Five minutes, so
 * a seek near its end lands past what the receiver's stream produced.
 */
const VP9 = "Copper Quay";

const SRT = `1
00:00:00,500 --> 00:02:00,000
The pier lights come on one by one.
`;

const ASS = `[Script Info]
ScriptType: v4.00+
[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:02:00.00,Default,,0,0,0,,{\\pos(80,120)}Salt Road
`;

/**
 * Preloaded into the media server (`node --import`), it moves that process's wall clock by the
 * milliseconds written in `E2E_CLOCK_FILE`, read again every 50 ms: Effect's clock reads
 * `Date.now`, and timers keep real time, as with libfaketime.
 */
const SHIFTED_CLOCK = [
  'import { readFileSync } from "node:fs";',
  "const file = process.env.E2E_CLOCK_FILE;",
  "const realNow = Date.now;",
  "let offset = 0;",
  "const read = () => {",
  '  try { offset = Number(readFileSync(file, "utf8")) || 0; } catch { offset = 0; }',
  "};",
  "read();",
  "setInterval(read, 50).unref();",
  "Date.now = () => realNow() + offset;",
].join("\n");

/** The ticket a page negotiates with, from the body it posts. */
const decodeNegotiation = Schema.decodeUnknownOption(Schema.Struct({ token: Schema.String }));

/** When a play ticket expires, from its `t1.<kid>.<aud>.<iat>.<exp>.` fields. */
const ticketExpiresAt = (ticket: string): number =>
  Number(/^t1\.[^.]+\.[^.]+\.\d+\.(?<exp>\d+)\./u.exec(ticket)?.groups?.["exp"]) * 1000;

let workspace = "";

let clockFile = "";

let media: MediaService | undefined;

let owner: Client;

let libraryId: LibraryId | undefined;

let context: BrowserContext;

let page: Page;

const titles = new Map<string, TitleId>();

const titleId = (name: string): TitleId => {
  const id = titles.get(name);

  if (id === undefined) throw new Error(`${name} was not scanned`);

  return id;
};

/** The rung of stream info's ladder the stream plays at: `Direct`, `Remux`, or `Transcode`. */
const activeRung = (target: Page) =>
  target.getByRole("list", { name: "Playback mode" }).locator('[aria-current="true"]');

const negotiateJson = Schema.toCodecJson(NegotiateResponse);

const negotiateAnswer = Schema.decodeUnknownSync(negotiateJson);

const seekAnswer = Schema.toCodecJson(SeekResponse);

/** Stream info's panel. */
const streamInfo = (target: Page) => target.getByRole("region", { name: "Stream info" });

const openInfo = async (target: Page): Promise<void> => {
  await revealControls(target);
  await target.getByRole("button", { name: "Stream info" }).click();
  await expect(streamInfo(target)).toBeVisible();
};

const closeInfo = async (target: Page): Promise<void> => {
  await target.getByRole("button", { name: "Close stream info" }).click();
  await expect(streamInfo(target)).toBeHidden();
};

/**
 * A change naming `generation`. On a CPU-only server every generation runs the same stages, so an
 * answer that carries one tells its generation apart in stream info, as `MARKED`.
 */
const marker = (generation: number) => ({
  at: EpochMillis.make(Date.now()),
  generation,
  cause: "capability",
  excluded: ["encode.qsv"],
  reason: "reproduced" as const,
});

/** What stream info shows of a `marker`. */
const MARKED = /Changed\s*\d\d:\d\d · probe failed too · encode\.qsv/u;

/** Marks each seek answer from now on with a `marker`; answers the generations moved to, in order. */
const markSeeks = async (target: Page): Promise<ReadonlyArray<number>> => {
  const moves: Array<number> = [];

  await target.route(`**${MEDIA_ROUTES.seek}`, async (route) => {
    const response = await route.fetch();
    const moved = Schema.decodeUnknownSync(seekAnswer)(await response.json());

    moves.push(moved.generation);
    await route.fulfill({
      response,
      json: Schema.encodeSync(seekAnswer)({
        ...moved,
        transcode: {
          ...moved.transcode,
          changes: [...moved.transcode.changes, marker(moved.generation)],
        },
      }),
    });
  });

  return moves;
};

/**
 * Keeps each negotiation answer from now on, in order, and marks the `nth` and later ones with a
 * `marker`, so stream info tells a later negotiation's stream from an earlier one's.
 */
const markNegotiations = async (
  target: Page,
  nth: number,
): Promise<ReadonlyArray<NegotiateResponse>> => {
  const answers: Array<NegotiateResponse> = [];

  await target.route(`**${MEDIA_ROUTES.negotiate}`, async (route) => {
    const response = await route.fetch();
    const answer = negotiateAnswer(await response.json());
    const { transcode } = answer;

    answers.push(answer);

    if (answers.length < nth || transcode === undefined) return route.fulfill({ response });

    return route.fulfill({
      response,
      json: Schema.encodeSync(negotiateJson)({
        ...answer,
        transcode: {
          ...transcode,
          changes: [...transcode.changes, marker(answer.generation ?? 0)],
        },
      }),
    });
  });

  return answers;
};

/**
 * Has the page note on its body (`data-stream-info-showed`) whether stream info shows `text` from
 * now on, even for a moment.
 */
const noteStreamInfoShowing = (target: Page, text: string): Promise<void> =>
  target.evaluate((watched) => {
    const observer = new MutationObserver(() => {
      const panel = document.querySelector('section[aria-label="Stream info"]');

      if (panel?.textContent.includes(watched) === true) {
        document.body.dataset.streamInfoShowed = "true";
      }
    });

    observer.observe(document.body, { subtree: true, childList: true, characterData: true });
  }, text);

/** The volume levels the TV was sent, in order. */
const levels = (commands: FakeReceiver["commands"]) =>
  commands.filter(([command]) => command === "setVolumeLevel").map(([, value]) => value);

/** The ticket parameter of each URL the receiver was given or fetched. */
const credentialsIn = (urls: ReadonlyArray<string>): ReadonlyArray<string> =>
  urls.map((url) => new URL(url).searchParams.get("ticket") ?? "");

test.beforeAll(async ({ browser }) => {
  if (stack === null) return;

  test.setTimeout(SETUP_TIMEOUT_MS);
  workspace = await makeWorkspace("media-web-casting-");

  const films = join(workspace, "Films");
  const folder = (name: string): string => join(films, `${name} (2022)`);

  await Promise.all([
    encodeClip(join(folder(DIRECT), `${DIRECT} (2022).mp4`), {
      seconds: 120,
      video: "h264",
      audio: [{ codec: "aac", language: "eng" }],
    }),
    writeText(join(folder(DIRECT), `${DIRECT} (2022).en.srt`), SRT),
    encodeClip(join(folder(REMUX), `${REMUX} (2022).mkv`), {
      seconds: 120,
      video: "h264",
      audio: [
        { codec: "aac", language: "eng" },
        { codec: "aac", language: "fra" },
      ],
    }),
    writeText(join(folder(REMUX), `${REMUX} (2022).en.srt`), SRT),
    writeText(join(folder(REMUX), `${REMUX} (2022).es.ass`), ASS),
    encodeClip(join(folder(HEVC), `${HEVC} (2022).mkv`), {
      seconds: 30,
      video: "hevc",
      audio: [{ codec: "aac", language: "eng" }],
    }),
    encodeClip(join(folder(VP9), `${VP9} (2022).mp4`), {
      seconds: 300,
      video: "vp9",
      audio: [{ codec: "aac", language: "eng" }],
      size: "426x240",
    }),
    ...[DIRECT, REMUX, HEVC, VP9].map((name) =>
      writeText(join(folder(name), "movie.nfo"), movieNfo(name, 2022)),
    ),
  ]);

  clockFile = join(workspace, "clock-offset");
  await writeText(clockFile, "0");
  buildMediaService();
  media = await startMediaService(offline(stack), [workspace], {
    NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(SHIFTED_CLOCK)}`,
    E2E_CLOCK_FILE: clockFile,
  });
  owner = await signInClient(stack, await createPerson(stack, "admin"));
  libraryId = await createLibrary(owner.platform, { name: `Casting ${run}`, folders: [films] });

  (await titlesByName(owner.platform, libraryId)).forEach((id, name) => titles.set(name, id));

  context = await browser.newContext();
  page = await context.newPage();
  await installCastFake(page);
  await signIn(page, owner.person);
});

test.afterAll(async () => {
  if (stack === null) return;

  await context.close();
  await removeLibrary(owner.platform, libraryId);
  await owner.platform.dispose();
  await media?.stop();
  await removePath(workspace);
});

/** Opens the cast menu and connects to the fake Chromecast. */
const castToTv = async (target: Page): Promise<void> => {
  await revealControls(target);
  await target.getByRole("button", { name: "Cast" }).click();
  await target
    .getByRole("dialog", { name: "Play on" })
    .getByRole("button", { name: /Chromecast/u })
    .click();
  await expect(target.getByTestId("casting-state")).toHaveText("Playing on Living Room TV");
  // The receiver reports its state a moment after a load, as a real one does.
  await expect.poll(async () => (await receiver(target)).playerState).toBe("PLAYING");
};

/** Where the owner's progress through `name` stands, as the core saved it. */
const savedSeconds = async (name: string): Promise<number> => {
  const detail = await owner.platform.movies.titles.get({ titleId: titleId(name) });

  return (detail.progress?.positionMs ?? 0) / 1000;
};

test("phone speed resets and disappears while the browser casts", async ({ browser }) => {
  const phone = await signedInPage(browser, owner.person, devices["Pixel 7 landscape"]);

  try {
    await phone.goto(moviesPath(`/watch/${titleId(DIRECT)}?start=0`));
    await expectPlayingPast(phone, 0.5);
    const video = phone.getByTestId("player-video");
    const speed = phone.getByRole("button", { name: /^Playback speed/u });

    await speed.tap();
    await phone.getByRole("menuitemradio", { name: "1.5×", exact: true }).tap();
    await expect(video).toHaveJSProperty("playbackRate", 1.5);

    // The browser owns the device picker and reports its result on the video.
    const setRemote = (connected: boolean) =>
      video.evaluate((element, active) => {
        if (!(element instanceof HTMLVideoElement)) throw new Error("Expected the player video");
        Object.defineProperty(element.remote, "state", {
          configurable: true,
          value: active ? "connected" : "disconnected",
        });
        element.remote.dispatchEvent(new Event(active ? "connect" : "disconnect"));
      }, connected);

    await setRemote(true);
    await expect(phone.getByRole("button", { name: "Cast" })).toBeVisible();
    await expect(speed).toHaveCount(0);
    await expect(video).toHaveJSProperty("playbackRate", 1);
    await setRemote(false);
    await expect(speed).toHaveAccessibleName("Playback speed");
  } finally {
    await phone.context().close();
  }
});

test("a Chromecast on the network gets a cast button, and casting loads the start's stream there with a receiver credential", async () => {
  await page.goto(moviesPath(`/watch/${titleId(DIRECT)}?start=0`));
  await expectPlayingPast(page, 2);
  await revealControls(page);
  await expect(page.getByRole("button", { name: "Cast" })).toBeHidden();

  await chooseSpeed(page, 1.5);
  await page.getByTestId("player").press("c");
  await castFake(page, "devicesAppear");
  await revealControls(page);
  await page.getByRole("button", { name: "Cast" }).click();

  // The stack's media server answers on 127.0.0.1, which no Chromecast can reach.
  const menu = page.getByRole("dialog", { name: "Play on" });

  await expect(menu.getByRole("note")).toContainText("can't reach");
  await expect(menu).toHaveCSS("opacity", "1");
  await capture(page, "cast-menu");
  await menu.getByRole("button", { name: /Chromecast/u }).click();
  await expect(page.getByTestId("casting-state")).toHaveText("Playing on Living Room TV");

  const [load] = (await receiver(page)).loads;
  const local = await videoState(page);

  expect(load).toMatchObject({
    contentType: "video/mp4",
    streamType: "BUFFERED",
    hlsSegmentFormat: null,
    title: DIRECT,
    seriesTitle: null,
    autoplay: true,
    activeTrackIds: [1],
  });
  expect(load?.contentId).toMatch(
    new RegExp(`^${stack?.mediaUrl ?? ""}/media/direct/\\w+\\?ticket=r1\\.`, "u"),
  );
  expect(load?.tracks).toEqual([
    expect.objectContaining({ trackId: 1, contentType: "text/vtt", name: "English" }),
  ]);

  // The receiver holds a credential for this start, never the start's ticket.
  const given = credentialsIn([load?.contentId ?? "", ...(load?.tracks ?? []).map((t) => t.url)]);

  expect(given.every(isReceiverCredential)).toBe(true);
  expect(load?.currentTime).toBeGreaterThan(1.5);
  await expect
    .poll(async () => (await receiver(page)).fetches.map(({ status }) => status))
    .toEqual([206]);
  expect(local.paused).toBe(true);
  await expect(page.getByRole("button", { name: /^Playback speed/u })).toHaveCount(0);
  await expect(page.getByTestId("player-video")).toHaveJSProperty("playbackRate", 1);
  await expect(page.getByRole("dialog", { name: "Play on" })).toBeHidden();
  // The TV shows the subtitles; the paused page shows none.
  expect(
    await page
      .getByTestId("player-video")
      .evaluate((element) =>
        element instanceof HTMLVideoElement
          ? Array.from(element.textTracks).filter((track) => track.mode === "showing").length
          : -1,
      ),
  ).toBe(0);
  await capture(page, "casting");

  // The TV loads its own copy of the subtitles, which this page cannot retime.
  await revealControls(page);
  await page.getByRole("button", { name: TRACKS }).click();

  const panel = page.getByRole("dialog", { name: TRACKS });
  const delay = panel.getByRole("group", { name: "Subtitle delay" });

  await expect(delay).toContainText("Not while casting");
  await expect(delay.getByRole("button", { name: "Later" })).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
});

test("the controls drive the receiver, and progress follows it", async () => {
  await advanceReceiver(page, 30);
  await page.getByTestId("player").press("k");
  await expect.poll(async () => (await receiver(page)).isPaused).toBe(true);

  await page.getByTestId("player").press("l");
  await expect.poll(async () => (await receiver(page)).commands).toContainEqual(["seek", 40]);
  await expect.poll(() => savedSeconds(DIRECT), { timeout: 15_000 }).toBeCloseTo(40, 0);

  await page.getByTestId("player").press("ArrowDown");
  await page.getByTestId("player").press("m");
  await page.getByTestId("player").press("c");

  const seen = await receiver(page);

  expect(seen.commands.map(([command]) => command)).toEqual(
    expect.arrayContaining(["playOrPause", "seek", "setVolumeLevel", "muteOrUnmute"]),
  );
  expect(seen.trackChanges.at(-1)).toEqual([]);

  // The volume slider: the TV hears where a drag settles, once, and unmutes there.
  const sent = levels(seen.commands).length;

  await revealControls(page);
  await page.getByRole("button", { name: "Unmute", exact: true }).hover();

  const box = await page.locator('[data-slot="volume-slider"]').boundingBox();

  if (box === null) throw new Error("The volume slider is not on screen");

  await page.mouse.move(box.x + box.width / 2, box.y + box.height * 0.9, { steps: 4 });
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height * 0.5, { steps: 8 });
  await page.mouse.up();

  await expect.poll(async () => levels((await receiver(page)).commands).length).toBe(sent + 1);

  const after = await receiver(page);

  expect(Number(levels(after.commands).at(-1))).toBeCloseTo(0.5, 1);
  expect(after.commands.findLast(([command]) => command === "muteOrUnmute")).toEqual([
    "muteOrUnmute",
    false,
  ]);
});

test("ending the cast continues on the page where the TV was", async () => {
  await page.getByTestId("player").press("k");
  await advanceReceiver(page, 52);
  await castFake(page, "disconnect");
  await expect(page.getByTestId("casting-state")).toBeHidden();
  await expectPositionNear(page, 52, 1.5);
  await expectPlayingPast(page, 52);
});

test("while Chrome connects to a device, the menu waits for it rather than offering a cancel that does nothing", async () => {
  await castFake(page, "holdConnection");
  await revealControls(page);
  await page.getByRole("button", { name: "Cast" }).click();
  await page
    .getByRole("dialog", { name: "Play on" })
    .getByRole("button", { name: /Chromecast/u })
    .click();
  await expect(page.getByRole("dialog", { name: "Play on" })).toBeHidden();
  await revealControls(page);
  await page.getByRole("button", { name: "Cast", exact: true }).click();

  const row = page
    .getByRole("dialog", { name: "Play on" })
    .getByRole("button", { name: /Chromecast/u });

  await expect(row).toBeDisabled();
  await expect(row).toContainText("Connecting…");
  await page.keyboard.press("Escape");

  await castFake(page, "completeConnection");
  await expect(page.getByTestId("casting-state")).toHaveText("Playing on Living Room TV");
  await castFake(page, "disconnect");
  await expect(page.getByTestId("casting-state")).toBeHidden();
});

test("an MKV casts as fMP4 HLS, and a seek past what it produced moves the stream first", async () => {
  await page.goto(moviesPath(`/watch/${titleId(REMUX)}?start=0`));
  await expectPlayingPast(page, 1);
  await castFake(page, "devicesAppear");

  // The media server keeps one stream per start: once the TV has it, the page must not negotiate
  // again (its player would otherwise replace the TV's stream).
  const negotiations: Array<string> = [];

  page.on("request", (request) => {
    if (request.url().endsWith(MEDIA_ROUTES.negotiate)) negotiations.push(request.url());
  });
  await castToTv(page);

  const afterCast = negotiations.length;

  await advanceReceiver(page, 5);
  await expect.poll(async () => (await receiver(page)).fetches.length).toBeGreaterThanOrEqual(2);
  // The page let go of its stream: its element holds nothing to play.
  expect((await videoState(page)).readyState).toBe(0);
  await castFake(page, "refetch");
  expect((await receiver(page)).fetches.map(({ status }) => status)).toEqual([200, 200, 200, 200]);
  expect(negotiations).toHaveLength(afterCast);
  // Every playlist and segment the receiver fetched carried its credential, never the ticket.
  expect(
    credentialsIn((await receiver(page)).fetches.map(({ url }) => url)).every(isReceiverCredential),
  ).toBe(true);

  const first = (await receiver(page)).loads.at(-1);

  expect(first).toMatchObject({
    contentType: "application/x-mpegurl",
    hlsSegmentFormat: "fmp4",
    title: REMUX,
  });
  expect(first?.contentId).toMatch(/\/media\/hls\/[\w-]+\/\d+\/index\.m3u8\?ticket=r1\./u);

  const before = (await receiver(page)).loads.length;

  // The receiver cannot move the stream itself, so the page asks the media server first.
  const seekRequest = page.waitForRequest(
    (request) => request.method() === "POST" && request.url().endsWith(MEDIA_ROUTES.seek),
  );

  await revealControls(page);
  await clickScrubber(page, 0.9);
  await seekRequest;

  // Then either the stream started a new generation there and the receiver reloads it, or that
  // part was already produced and the receiver seeks in place.
  await expect
    .poll(async () => {
      const seen = await receiver(page);
      const reloaded = seen.loads.length > before ? seen.loads.at(-1) : undefined;

      return reloaded === undefined
        ? seen.commands.some(([command, at]) => command === "seek" && Number(at) > 100)
        : reloaded.currentTime > 100 &&
            reloaded.contentId !== first?.contentId &&
            isReceiverCredential(new URL(reloaded.contentId).searchParams.get("ticket") ?? "");
    })
    .toBe(true);

  // Leaving the player stops the TV but keeps the device, so the next title casts by itself. The
  // app navigates in place, as it does to the next episode; a reload would start the fake over.
  await page.evaluate(
    (path) => {
      window.history.pushState({}, "", path);
      window.dispatchEvent(new PopStateEvent("popstate"));
    },
    moviesPath(`/watch/${titleId(DIRECT)}?start=0`),
  );
  await expect(page.getByTestId("casting-state")).toHaveText("Playing on Living Room TV");
  await expect.poll(async () => (await receiver(page)).loads.at(-1)?.title).toBe(DIRECT);
});

test("a codec the receiver cannot play casts as a transcode it plays", async () => {
  await page.goto(moviesPath(`/watch/${titleId(HEVC)}?start=0`));
  await expectPlayingPast(page, 1);
  await castFake(page, "devicesAppear");

  const negotiated = page.waitForResponse(
    (response) => response.url().endsWith(MEDIA_ROUTES.negotiate) && response.ok(),
  );

  await castToTv(page);

  const body: unknown = await (await negotiated).json();

  expect(body).toMatchObject({ video: { codec: "h264" } });
  expect(JSON.stringify(body)).toMatch(/"mode":"transcode-/u);
  expect((await receiver(page)).loads.at(-1)).toMatchObject({
    contentType: "application/x-mpegurl",
    hlsSegmentFormat: "fmp4",
  });
  await expect
    .poll(async () => (await receiver(page)).fetches.map(({ status }) => status).slice(-2))
    .toEqual([200, 200]);
  await castFake(page, "disconnect");
});

test("stream info describes the stream the TV plays, follows the generation its seek moves to, and the page's again after", async () => {
  await page.goto(moviesPath(`/watch/${titleId(VP9)}?start=0`));
  await expectPlayingPast(page, 1);

  const info = streamInfo(page);

  await openInfo(page);
  await expect(activeRung(page)).toHaveText("Direct");
  await expect(info).not.toContainText("Encode");
  await closeInfo(page);
  await castFake(page, "devicesAppear");

  const negotiated = page.waitForResponse(
    (response) => response.url().endsWith(MEDIA_ROUTES.negotiate) && response.ok(),
  );

  await castToTv(page);

  const cast = negotiateAnswer(await (await negotiated).json());
  const first = cast.generation ?? 0;

  expect(cast.mode).toMatch(/^transcode-/u);
  expect(first).toBeGreaterThan(0);

  // The TV plays the transcode, so stream info shows its stages, not the page's direct file.
  await openInfo(page);
  await expect(activeRung(page)).toHaveText("Transcode");
  await expect(info).toContainText("Decode · CPU");
  await expect(info).toContainText("Encode · CPU");
  await expect(info).not.toContainText("Changed");
  await closeInfo(page);

  // On a CPU-only server every generation runs the same stages, so each seek answer gets a change
  // that names its generation: stream info shows it only once it follows the generation the TV
  // moved to.
  const moves = await markSeeks(page);

  const loads = (await receiver(page)).loads.length;

  await revealControls(page);
  await clickScrubber(page, 0.9);
  await expect.poll(() => moves.at(-1) ?? 0).toBeGreaterThan(first);
  await expect.poll(async () => (await receiver(page)).loads.length).toBeGreaterThan(loads);
  await page.unroute(`**${MEDIA_ROUTES.seek}`);
  await openInfo(page);
  await expect(activeRung(page)).toHaveText("Transcode");
  await expect(info).toContainText("Encode · CPU");
  await expect(info).toContainText(MARKED);
  await closeInfo(page);

  // The page takes the start back where the TV was, with the direct file, and stream info says so.
  await castFake(page, "disconnect");
  await expect(page.getByTestId("casting-state")).toBeHidden();
  await expect
    .poll(async () => {
      const { readyState, currentTime } = await videoState(page);

      return readyState > 0 && currentTime > 200;
    })
    .toBe(true);
  await openInfo(page);
  await expect(activeRung(page)).toHaveText("Direct");
  await expect(info).not.toContainText("Encode");
  await expect(info).not.toContainText("Changed");
  await closeInfo(page);
});

test("stream info keeps the TV's generation until the TV takes the next one's load", async () => {
  await page.goto(moviesPath(`/watch/${titleId(VP9)}?start=0`));
  await expectPlayingPast(page, 1);
  await castFake(page, "devicesAppear");
  await castToTv(page);

  const info = streamInfo(page);
  const moves = await markSeeks(page);
  const loads = (await receiver(page)).loads.length;

  // The seek moves the stream to a new generation, whose load the TV holds unanswered.
  await castFake(page, "holdLoad");
  await revealControls(page);
  await clickScrubber(page, 0.9);
  await expect.poll(() => moves.length).toBe(1);
  await expect.poll(async () => (await receiver(page)).loads.length).toBe(loads + 1);
  await openInfo(page);
  await expect(activeRung(page)).toHaveText("Transcode");
  await expect(info).not.toContainText("Changed");

  await castFake(page, "releaseLoad");
  await expect(info).toContainText(MARKED);
  await closeInfo(page);
  await page.unroute(`**${MEDIA_ROUTES.seek}`);
  await castFake(page, "disconnect");
});

test("a generation the TV refuses never reaches stream info, and the page takes over", async () => {
  await page.goto(moviesPath(`/watch/${titleId(VP9)}?start=0`));
  await expectPlayingPast(page, 1);
  await castFake(page, "devicesAppear");
  await castToTv(page);

  const info = streamInfo(page);
  const moves = await markSeeks(page);
  const loads = (await receiver(page)).loads.length;

  await noteStreamInfoShowing(page, "Changed");
  await castFake(page, "holdLoad");
  await revealControls(page);
  await clickScrubber(page, 0.9);
  await expect.poll(() => moves.length).toBe(1);
  await expect.poll(async () => (await receiver(page)).loads.length).toBe(loads + 1);
  await openInfo(page);
  await expect(info).not.toContainText("Changed");

  await castFake(page, "refuseLoad");
  await expect(page.getByText("The TV couldn't play this. Continuing here.")).toBeVisible();
  await expect(page.getByTestId("casting-state")).toBeHidden();
  await expect(activeRung(page)).toHaveText("Direct");
  expect(await page.locator("body").getAttribute("data-stream-info-showed")).toBeNull();
  await closeInfo(page);
  await page.unroute(`**${MEDIA_ROUTES.seek}`);
});

test("a load of a cast session that ended, answered late, leaves the newer session's stream on the TV and in stream info", async () => {
  await page.goto(moviesPath(`/watch/${titleId(VP9)}?start=0`));
  await expectPlayingPast(page, 1);
  await castFake(page, "devicesAppear");

  const info = streamInfo(page);
  const negotiated = await markNegotiations(page, 2);

  // The first session's load goes unanswered until after the device disconnects and reconnects.
  await castFake(page, "holdLoad");
  await revealControls(page);
  await page.getByRole("button", { name: "Cast" }).click();
  await page
    .getByRole("dialog", { name: "Play on" })
    .getByRole("button", { name: /Chromecast/u })
    .click();
  await expect.poll(async () => (await receiver(page)).loads.length).toBe(1);
  await castFake(page, "disconnect");
  // The phone takes playback back before the first receiver load answers.
  await expectPlayingPast(page, 1);
  await castToTv(page);
  expect(negotiated).toHaveLength(3);

  const [first, , second] = negotiated;
  const newer = (await receiver(page)).loads[1]?.contentId ?? "";

  await openInfo(page);
  await expect(info).toContainText(MARKED);

  // The first session ends its own stream once it hears its load was taken: by then it is done.
  const stopped = page.waitForRequest(
    (request) =>
      request.url().endsWith(MEDIA_ROUTES.stop) &&
      (request.postData() ?? "").includes(first?.streamId ?? "none"),
  );

  await castFake(page, "releaseLoad");
  await stopped;
  await expect(info).toContainText(MARKED);
  expect((await receiver(page)).media).toBe(newer);
  expect(newer).toContain(`/${second?.streamId ?? "none"}/`);
  await expect(page.getByTestId("casting-state")).toHaveText("Playing on Living Room TV");
  await closeInfo(page);
  await page.unroute(`**${MEDIA_ROUTES.negotiate}`);
  await castFake(page, "disconnect");
});

test("leaving the player while casting saves where the TV was", async () => {
  // A page load starts the fake over, disconnected.
  await page.goto(moviesPath(`/watch/${titleId(DIRECT)}?start=0`));
  await expectPlayingPast(page, 1);
  await castFake(page, "devicesAppear");
  await castToTv(page);
  await advanceReceiver(page, 70);
  // A pause reports the TV's position at once, like the reports every ten seconds do.
  await page.getByTestId("player").press("k");
  await expect.poll(async () => (await receiver(page)).isPaused).toBe(true);
  await expect.poll(() => savedSeconds(DIRECT)).toBeCloseTo(70, 0);
  await advanceReceiver(page, 75);
  // Back in the app, as a viewer leaves: the player closes and reports where the start stopped.
  await revealControls(page);
  await page.getByRole("button", { name: "Back to details" }).click();
  await expect(page).toHaveURL(new RegExp(`/title/${titleId(DIRECT)}$`, "u"));
  await expect.poll(async () => (await receiver(page)).commands.at(-1)?.[0]).toBe("stop");
  await expect.poll(() => savedSeconds(DIRECT)).toBeCloseTo(75, 0);
});

test("a TV whose media fails hands playback back to the page", async () => {
  await page.goto(moviesPath(`/watch/${titleId(DIRECT)}?start=0`));
  await expectPlayingPast(page, 1);
  await castFake(page, "devicesAppear");
  await castToTv(page);
  await advanceReceiver(page, 20);

  // The receiver goes idle with an error (a download failed); the cast session stays connected.
  await castFake(page, "fail");
  await expect(page.getByText("The TV stopped playing this. Continuing here.")).toBeVisible();
  await expect(page.getByTestId("casting-state")).toBeHidden();
  await expectPositionNear(page, 20, 1.5);
  await expectPlayingPast(page, 20);
});

test("audio changes in quick succession leave the TV on the stream the media server keeps", async () => {
  await page.goto(moviesPath(`/watch/${titleId(REMUX)}?start=0`));
  await expectPlayingPast(page, 1);
  await castFake(page, "devicesAppear");
  await castToTv(page);

  // The first change's negotiation reaches the media server after the second's: run side by
  // side, the server would keep the first's stream and drop the one the TV plays.
  let held = false;

  await page.route(`**${MEDIA_ROUTES.negotiate}`, async (route) => {
    if (!held) {
      held = true;
      await page.waitForTimeout(1_500);
    }

    await route.continue();
  });

  const before = (await receiver(page)).loads.length;

  await revealControls(page);
  await page.getByRole("button", { name: TRACKS }).click();

  const audio = page.getByRole("radiogroup", { name: "Audio" });

  await audio.getByRole("radio", { name: "French" }).click();
  await audio.getByRole("radio", { name: "English" }).click();
  await page.keyboard.press("Escape");

  // Both changes reach the TV in order, and the stream it ends on is still served.
  await expect
    .poll(async () => (await receiver(page)).loads.length, { timeout: 15_000 })
    .toBe(before + 2);
  await page.unroute(`**${MEDIA_ROUTES.negotiate}`);
  await castFake(page, "refetch");
  expect((await receiver(page)).fetches.slice(-2).map(({ status }) => status)).toEqual([200, 200]);
  await castFake(page, "disconnect");
});

test("a Chromecast shows a preselected or newly chosen authored subtitle only in the video", async () => {
  await page.goto(moviesPath(`/watch/${titleId(REMUX)}?start=0`));
  await expectPlayingPast(page, 1);
  await castFake(page, "devicesAppear");

  const choose = async (name: string) => {
    await revealControls(page);
    await page.getByRole("button", { name: TRACKS }).click();
    const panel = page.getByRole("dialog", { name: TRACKS });
    await panel.getByRole("radiogroup", { name: "Subtitles" }).getByRole("radio", { name }).click();
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
  };

  const negotiation = () =>
    page.waitForResponse(
      (response) => response.url().endsWith(MEDIA_ROUTES.negotiate) && response.ok(),
      { timeout: 15_000 },
    );

  const [local] = await Promise.all([negotiation(), choose("Spanish")]);
  const stream = negotiateAnswer(await local.json());
  const styled = stream.subtitles.find((track) => track.codec === "ass");
  expect(styled?.url).toBeDefined();
  expect(stream.burnedInSubtitle).toBe(styled?.id);
  await expectPlayingPast(page, 2);

  const expectLoad = async (name: string, change: () => Promise<void>) => {
    const before = await receiver(page);
    const [next] = await Promise.all([negotiation(), change()]);
    const answer = negotiateAnswer(await next.json());

    expect(answer.burnedInSubtitle).toBe(name === "Spanish" ? styled?.id : undefined);
    await expect
      .poll(
        async () =>
          (await receiver(page)).fetches.slice(before.fetches.length).map((fetch) => fetch.status),
        { timeout: 15_000 },
      )
      .toEqual([200, 200]);
    const seen = await receiver(page);
    const load = seen.loads.at(-1);
    expect(seen.loads).toHaveLength(before.loads.length + 1);
    expect(load?.tracks.map((track) => track.name)).toEqual(["English"]);
    expect(load?.activeTrackIds).toEqual(name === "English" ? [load?.tracks[0]?.trackId] : []);
    expect(seen.trackChanges).toEqual([]);
  };

  await expectLoad("Spanish", () => castToTv(page));
  await expectLoad("English", () => choose("English"));
  await expectLoad("Spanish", () => choose("Spanish"));
  await expectLoad("Off", () => choose("Off"));
  await castFake(page, "disconnect");
});

test("a quality chosen while casting reaches the TV's stream", async () => {
  await page.goto(moviesPath(`/watch/${titleId(REMUX)}?start=0`));
  await expectPlayingPast(page, 1);
  await castFake(page, "devicesAppear");
  await castToTv(page);

  const asked: Array<string> = [];

  const onRequest = (request: Request) => {
    if (request.url().endsWith(MEDIA_ROUTES.negotiate)) asked.push(request.postData() ?? "");
  };

  page.on("request", onRequest);

  const before = (await receiver(page)).loads.length;

  await revealControls(page);
  await page.getByRole("button", { name: TRACKS }).click();
  await page.getByRole("dialog", { name: TRACKS }).getByRole("radio", { name: "480p" }).click();
  await page.keyboard.press("Escape");

  // The TV gets a stream negotiated with the cap, not just the page's menu.
  await expect
    .poll(async () => (await receiver(page)).loads.length, { timeout: 15_000 })
    .toBe(before + 1);
  expect(asked.at(-1)).toContain('"maxHeight":480');
  page.off("request", onRequest);
  await castFake(page, "disconnect");
});

test("a start that sat paused past its ticket's expiry casts with a new start", async () => {
  const tokens: Array<string> = [];

  const onRequest = (request: Request): void => {
    if (request.method() !== "POST" || !request.url().endsWith(MEDIA_ROUTES.negotiate)) return;
    const body = decodeNegotiation(request.postDataJSON());

    if (Option.isSome(body)) tokens.push(body.value.token);
  };

  page.on("request", onRequest);

  try {
    await page.goto(moviesPath(`/watch/${titleId(DIRECT)}?start=0`));
    await expectPlayingPast(page, 2);
    await page.getByTestId("player").press("k");

    const [ticket = ""] = tokens;

    // The media server's clock passes the start's ticket; the core mints new ones on its own.
    await writeText(clockFile, String(ticketExpiresAt(ticket) + 500 - Date.now()));
    await castFake(page, "devicesAppear");
    await castToTv(page);

    const load = (await receiver(page)).loads.at(-1);

    expect(credentialsIn([load?.contentId ?? ""]).every(isReceiverCredential)).toBe(true);
    // The receiver's stream came from a new start, with a ticket the moved clock still admits.
    expect(tokens.at(-1)).not.toBe(ticket);
    await expect
      .poll(async () => (await receiver(page)).fetches.map(({ status }) => status))
      .toEqual([206]);
  } finally {
    page.off("request", onRequest);
    await writeText(clockFile, "0");
  }
});

test("a movie page joins no cast another tab started, such as a song from /music", async () => {
  // Another tab of the origin casts a song before this page opens.
  await otherTabCasting(page, {
    contentId: `${stack?.mediaUrl ?? ""}/media/music/stream/song1?p=original`,
    duration: 180,
    currentTime: 40,
  });

  try {
    await page.goto(moviesPath(`/watch/${titleId(DIRECT)}?start=0`));
    await expectPlayingPast(page, 2);

    const seen = await receiver(page);

    expect(seen.castState).not.toBe("CONNECTED");
    expect(seen.loads).toStrictEqual([]);
  } finally {
    await otherTabStops(page);
  }
});

/** The clock of the owner's movies group session. */
const sessionClock = async () => {
  const current = await owner.platform.core.together.get({ domain: "movies" });

  if (current?.state !== "joined") throw new Error("The host is in no session");

  return current.clock;
};

test("a group session follows the device its host casts to", async () => {
  await page.goto(moviesPath(`/watch/${titleId(DIRECT)}?start=0`));
  await expectPlayingPast(page, 2);
  await revealControls(page);
  await page.getByRole("button", { name: "Watch together" }).click();
  await page.getByRole("button", { name: "Start session" }).click();
  await expect(page.getByRole("region", { name: "Watching together" })).toBeVisible();

  await castFake(page, "devicesAppear");
  await castToTv(page);
  // The host's controls move the session's clock, and the TV follows the clock (D35).
  await page.getByTestId("player").press("k");
  await expect.poll(async () => (await sessionClock()).status).toBe("paused");
  await expect.poll(async () => (await receiver(page)).isPaused).toBe(true);

  const pausedAt = (await sessionClock()).positionAtAnchorMs;

  await page.getByTestId("player").press("l");
  await expect
    .poll(async () => (await sessionClock()).positionAtAnchorMs, { timeout: 10_000 })
    .toBeGreaterThan(pausedAt + 8_000);

  const seekedTo = (await sessionClock()).positionAtAnchorMs / 1000;

  await expect
    .poll(async () => Math.abs((await receiver(page)).currentTime - seekedTo), { timeout: 10_000 })
    .toBeLessThan(1.5);
  await castFake(page, "disconnect");
  await revealControls(page);
  await page.getByRole("button", { name: "End session" }).click();
});

test("signing out mid-cast ends the receiver's stream", async () => {
  await page.goto(moviesPath(`/watch/${titleId(REMUX)}?start=0`));
  await expectPlayingPast(page, 1);
  await castFake(page, "devicesAppear");
  await castToTv(page);
  await castFake(page, "refetch");
  expect((await receiver(page)).fetches.slice(-2).map(({ status }) => status)).toEqual([200, 200]);

  const fetched = (await receiver(page)).fetches.at(-1)?.url ?? "";

  // The browser's own sign-in ends, as signing it out from another of the owner's devices does.
  const sessions = await owner.platform.core.auth.sessions.list({
    paginationOpts: { numItems: 50, cursor: null },
  });

  await Promise.all(
    sessions.page
      .filter((each) => !each.current)
      .map((each) => owner.platform.core.auth.sessions.end({ sessionId: each.sessionId })),
  );

  await expect
    .poll(
      async () => {
        const answer = await fetch(fetched);

        await answer.body?.cancel();

        return answer.status;
      },
      { timeout: 30_000 },
    )
    .not.toBe(200);
});
