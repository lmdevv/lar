import { expect, test } from "@playwright/test";
import type { Browser, BrowserContext, Page, WebSocketRoute } from "@playwright/test";

import { audioSeconds, pausedAt, watchMedia } from "./audio";
import { FIRST_SONG, startMediaService, writeMusicLibrary } from "./media-service";
import type { MediaService } from "./media-service";
import {
  NO_STACK,
  addHouseholdLibrary,
  createPerson,
  reachableStack,
  signIn,
  signInClient,
} from "./people";
import type { Person } from "./people";
import type { StackEnv } from "./stack-env";

const stack = await reachableStack();

test.skip(stack === null, NO_STACK);

test.describe.configure({ mode: "serial" });

/** Long enough to pause, seek, and move inside one song. */
const SONG_SECONDS = 180;

/** A remote pause lands well inside this on a dev stack; the lane measures the real delay. */
const PAUSE_BOUND_MS = 1000;

let media: MediaService | undefined;

let album = "";

test.beforeAll(async () => {
  if (stack === null) return;

  const library = await writeMusicLibrary(SONG_SECONDS);

  album = library.album;
  media = await startMediaService(stack, library.root);
  await addHouseholdLibrary(stack, library.root);
});

test.afterAll(async () => {
  await media?.stop();
});

interface OpenBrowser {
  readonly context: BrowserContext;
  readonly page: Page;
}

/** A browser of its own, one device, with `person` signed in at `/music/`. */
const openBrowser = async (
  browser: Browser,
  baseURL: string | undefined,
  person: Person,
): Promise<OpenBrowser> => {
  const context = await browser.newContext(baseURL === undefined ? {} : { baseURL });
  const page = await context.newPage();

  await watchMedia(page);
  await signIn(page, person);
  await page.goto("/music/");

  return { context, page };
};

const playFirstSong = async (page: Page): Promise<void> => {
  await page.goto("/music/albums");
  await page.getByRole("link", { name: album }).first().click();
  await expect(page.getByRole("heading", { name: album })).toBeVisible();
  await page
    .getByRole("main")
    .getByRole("row", { name: new RegExp(FIRST_SONG, "u") })
    .dblclick();
  await expect.poll(() => audioSeconds(page), { timeout: 30_000 }).toBeGreaterThan(1);
};

const playerOf = (page: Page) => page.getByRole("region", { name: "Player" });

test("a pause in one of Aiko's browsers pauses the other at once, and a move continues the song there", async ({
  browser,
  baseURL,
}) => {
  if (stack === null) return;

  const aiko = await createPerson(stack, "aiko", "member");
  const laptop = await openBrowser(browser, baseURL, aiko);
  const desk = await openBrowser(browser, baseURL, aiko);

  try {
    await playFirstSong(laptop.page);
    await desk.page.goto("/music/");
    await expect(desk.page.getByRole("status").filter({ hasText: "Playing on" })).toBeVisible({
      timeout: 15_000,
    });

    const sentAt = await desk.page.evaluate(() => Date.now());

    await playerOf(desk.page).getByRole("button", { name: "Pause", exact: true }).click();
    await expect.poll(() => audioSeconds(laptop.page)).toBe(0);

    const delay = (await pausedAt(laptop.page)) - sentAt;

    console.log(`remote pause landed after ${String(delay)} ms`);
    expect(delay).toBeLessThan(PAUSE_BOUND_MS);

    await playerOf(desk.page).getByRole("button", { name: "Play", exact: true }).click();
    await expect.poll(() => audioSeconds(laptop.page)).toBeGreaterThan(0);

    const before = await audioSeconds(laptop.page);

    await desk.page.getByRole("button", { name: "Play on another device" }).click();
    await desk.page.getByRole("menuitemradio", { name: /This browser/u }).click();

    await expect.poll(() => audioSeconds(desk.page), { timeout: 15_000 }).toBeGreaterThan(0);
    await expect.poll(() => audioSeconds(laptop.page)).toBe(0);
    expect(Math.abs((await audioSeconds(desk.page)) - before)).toBeLessThan(5);
    await expect(desk.page.getByRole("status").filter({ hasText: "Playing on" })).toHaveCount(0);
    await expect(laptop.page.getByRole("status").filter({ hasText: "Playing on" })).toBeVisible();
  } finally {
    await laptop.context.close();
    await desk.context.close();
  }
});

test("a move to a browser that closed before it loads waits for it, then says it didn't respond", async ({
  browser,
  baseURL,
}) => {
  if (stack === null) return;

  const aiko = await createPerson(stack, "aiko", "member");
  const laptop = await openBrowser(browser, baseURL, aiko);
  const desk = await openBrowser(browser, baseURL, aiko);

  try {
    await playFirstSong(laptop.page);
    await desk.page.goto("/music/");
    await expect(desk.page.getByRole("status").filter({ hasText: "Playing on" })).toBeVisible({
      timeout: 15_000,
    });
    // The core counts the closed desk online until its last report is 30 seconds old.
    await desk.context.close();

    await laptop.page.getByRole("button", { name: "Play on another device" }).click();

    const deskRow = laptop.page
      .getByRole("menu", { name: "Play on" })
      .getByRole("menuitemradio")
      .filter({ hasNotText: "This browser" });

    await deskRow.click();

    // The core took the move, which stopped the laptop, but nothing loads it on the desk.
    await expect.poll(() => audioSeconds(laptop.page), { timeout: 15_000 }).toBe(0);
    await expect(deskRow.getByRole("img", { name: "Starting" })).toBeVisible();
    await expect(
      laptop.page.getByText("That device didn't respond. Check that it's online and try again."),
    ).toBeVisible({ timeout: 15_000 });
  } finally {
    await laptop.context.close();
    await desk.context.close();
  }
});

test("Aiko seeks her other browser, and plays an album there from the album's menu", async ({
  browser,
  baseURL,
}) => {
  if (stack === null) return;

  const aiko = await createPerson(stack, "aiko", "member");
  const laptop = await openBrowser(browser, baseURL, aiko);
  const desk = await openBrowser(browser, baseURL, aiko);

  try {
    await playFirstSong(laptop.page);
    await desk.page.goto("/music/");
    await expect(desk.page.getByRole("status").filter({ hasText: "Playing on" })).toBeVisible({
      timeout: 15_000,
    });

    // The seek bar's control, clicked two thirds along: 2 minutes into the 3-minute song.
    const bar = playerOf(desk.page)
      .getByRole("slider", { name: "Seek" })
      .locator("xpath=ancestor::div[contains(@class,'touch-none')][1]");

    const box = await bar.boundingBox();

    if (box === null) throw new Error("The seek bar has no box");
    await bar.click({ position: { x: (box.width * 120) / SONG_SECONDS, y: box.height / 2 } });
    await expect.poll(() => audioSeconds(laptop.page)).toBeGreaterThan(115);
    expect(await audioSeconds(laptop.page)).toBeLessThan(130);

    await laptop.page.getByRole("button", { name: "Pause", exact: true }).first().click();
    await expect.poll(() => audioSeconds(laptop.page)).toBe(0);

    await desk.page.goto("/music/albums");
    await desk.page.getByRole("link", { name: album }).first().click();
    await desk.page
      .getByRole("button", { name: `More actions for ${album}` })
      .first()
      .click();
    await desk.page.getByRole("menuitem", { name: "Play on" }).click();
    await desk.page.getByRole("menuitem", { name: /Chrome/u }).click();

    await expect.poll(() => audioSeconds(laptop.page), { timeout: 15_000 }).toBeGreaterThan(0);
    await expect.poll(() => audioSeconds(laptop.page)).toBeLessThan(10);
    await expect(playerOf(laptop.page).getByText(FIRST_SONG)).toBeVisible();
  } finally {
    await laptop.context.close();
    await desk.context.close();
  }
});

test("a tab that takes over Aiko's browser stops the tab before it, so a remote pause silences the browser", async ({
  browser,
  baseURL,
}) => {
  if (stack === null) return;

  const aiko = await createPerson(stack, "aiko", "member");
  const laptop = await openBrowser(browser, baseURL, aiko);
  const phone = await openBrowser(browser, baseURL, aiko);
  const secondTab = await laptop.context.newPage();

  try {
    await watchMedia(secondTab);
    await playFirstSong(laptop.page);
    await playFirstSong(secondTab);

    await expect.poll(() => audioSeconds(laptop.page), { timeout: 15_000 }).toBe(0);
    expect(await audioSeconds(secondTab)).toBeGreaterThan(0);

    await phone.page.goto("/music/");
    await expect(phone.page.getByRole("status").filter({ hasText: "Playing on" })).toBeVisible({
      timeout: 15_000,
    });
    await playerOf(phone.page).getByRole("button", { name: "Pause", exact: true }).click();

    await expect.poll(() => audioSeconds(secondTab)).toBe(0);
    expect(await audioSeconds(laptop.page)).toBe(0);
  } finally {
    await laptop.context.close();
    await phone.context.close();
  }
});

test("a silent Jam tab shows the playing tab's progress and seeks from it", async ({
  browser,
  baseURL,
}) => {
  if (stack === null) return;

  const aiko = await createPerson(stack, "aiko", "member");
  const { context, page } = await openBrowser(browser, baseURL, aiko);

  try {
    await playFirstSong(page);
    await playerOf(page).getByRole("button", { name: "Queue", exact: true }).click();
    await page.getByRole("button", { name: "Start a Jam" }).click();
    await page
      .getByRole("dialog", { name: "Start a Jam" })
      .getByRole("button", { name: "Start a Jam" })
      .click();
    await expect(page.getByRole("dialog", { name: "Your Jam" })).toBeVisible();
    await page.keyboard.press("Escape");

    const other = await context.newPage();

    await watchMedia(other);
    await other.goto("/music/");
    await expect(playerOf(other).getByRole("button", { name: "Pause", exact: true })).toBeVisible();

    const seek = playerOf(other).getByRole("slider", { name: "Seek" });
    const position = async () => Number(await seek.inputValue());

    await page.keyboard.press("ArrowRight");
    await expect.poll(() => audioSeconds(page)).toBeGreaterThan(10);
    await expect.poll(position).toBeGreaterThan(10_000);

    const shown = await position();

    await expect.poll(position).toBeGreaterThan(shown);

    const before = await audioSeconds(page);
    const at = performance.now();

    await other.keyboard.press("ArrowRight");
    await expect
      .poll(
        async () => {
          const after = await audioSeconds(page);

          return after - before - (performance.now() - at) / 1000;
        },
        { timeout: 15_000 },
      )
      .toBeCloseTo(10, 0);
    expect(await audioSeconds(other)).toBe(0);
  } finally {
    await context.close();
  }
});

test("Sam's list holds only his own devices, and Mateo cannot control Aiko's", async ({
  browser,
  baseURL,
}) => {
  if (stack === null) return;

  const aiko = await createPerson(stack, "aiko", "member");
  const sam = await createPerson(stack, "sam", "member");
  const mateo = await createPerson(stack, "mateo", "member");
  const laptop = await openBrowser(browser, baseURL, aiko);
  const samsLaptop = await openBrowser(browser, baseURL, sam);
  const aikoClient = await signInClient(stack, aiko);
  const mateoClient = await signInClient(stack, mateo);

  try {
    await playFirstSong(laptop.page);
    await samsLaptop.page.keyboard.press("d");

    const list = samsLaptop.page.getByRole("menu", { name: "Play on" });

    await expect(list.getByRole("menuitemradio")).toHaveCount(1);
    await expect(list.getByText("No other devices right now")).toBeVisible();

    const [target] = await aikoClient.core.connect.targets.list({});

    expect(target).toBeDefined();

    if (target === undefined) return;

    await expect(
      mateoClient.core.connect.targets.control({ deviceId: target.deviceId, playing: false }),
    ).rejects.toThrow();
    expect(await mateoClient.core.connect.targets.list({})).toStrictEqual([]);
    await expect.poll(() => audioSeconds(laptop.page)).toBeGreaterThan(0);
  } finally {
    await aikoClient.dispose();
    await mateoClient.dispose();
    await laptop.context.close();
    await samsLaptop.context.close();
  }
});

/** A custom sleep timer follows a move, fades once, and stays paused until resume. */
const sleepFollowsAMove = async (
  core: StackEnv,
  browser: Browser,
  baseURL: string | undefined,
): Promise<void> => {
  const person = await createPerson(core, "sleep-move", "member");
  const source = await openBrowser(browser, baseURL, person);
  const target = await openBrowser(browser, baseURL, person);
  const platform = await signInClient(core, person);

  try {
    await playFirstSong(source.page);
    const timer = source.page.getByRole("button", { name: "Sleep timer" });
    await timer.click();
    await source.page.getByLabel("Custom minutes").fill("1");
    await source.page.getByRole("button", { name: "Set", exact: true }).click();
    await expect(timer).toHaveAttribute("aria-pressed", "true");
    const armed = await platform.music.sleep.get({});

    if (armed?.target.mode !== "timed") throw new Error("Missing timed sleep");
    await target.page.goto("/music/");
    await target.page.getByRole("button", { name: "Play on another device" }).click();
    await target.page.getByRole("menuitemradio", { name: /This browser/u }).click();
    await expect.poll(() => audioSeconds(target.page)).toBeGreaterThan(0);
    await expect.poll(() => audioSeconds(source.page)).toBe(0);

    const volume = () =>
      target.page.evaluate(
        () => [...(window.musicTestMedia ?? [])].find((element) => !element.paused)?.volume ?? 0,
      );

    const pauses = () => target.page.evaluate(() => window.musicTestPauseCount ?? 0);
    const before = await pauses();
    const level = await volume();
    expect(level).toBeGreaterThan(0);
    await target.page.waitForTimeout(Math.max(0, armed.target.endsAt + 5000 - Date.now()));
    const middle = await volume();
    expect(middle / level).toBeGreaterThan(0.35);
    expect(middle / level).toBeLessThan(0.65);
    await expect.poll(() => audioSeconds(target.page), { timeout: 10000 }).toBe(0);
    const elapsed = (await pausedAt(target.page)) - armed.target.endsAt;
    expect(elapsed).toBeGreaterThanOrEqual(9900);
    expect(elapsed).toBeLessThan(11500);
    expect(await platform.music.sleep.get({})).toBeNull();
    await playerOf(target.page).getByRole("button", { name: "Play", exact: true }).click();
    await expect.poll(volume).toBe(level);
    expect(await pauses()).toBe(before + 1);
    expect(await audioSeconds(source.page)).toBe(0);
  } finally {
    await platform.dispose();
    await source.context.close();
    await target.context.close();
  }
};

/** A sleep deadline pauses the browser while Connect is offline; it stays paused on reconnect. */
const sleepPausesOffline = async (
  core: StackEnv,
  browser: Browser,
  baseURL: string | undefined,
): Promise<void> => {
  const person = await createPerson(core, "sleep-offline", "member");
  const { page, context } = await openBrowser(browser, baseURL, person);
  const platform = await signInClient(core, person);
  let offline = false;
  let socket: WebSocketRoute | undefined;

  try {
    await page.routeWebSocket("**/sync", async (route) => {
      if (offline) {
        await route.close({ code: 1011 });

        return;
      }

      socket = route;
      route.connectToServer();
    });
    await playFirstSong(page);
    const timer = page.getByRole("button", { name: "Sleep timer" });
    const armed = await platform.music.sleep.set({ mode: "timed", minutes: 1 });

    if (armed.target.mode !== "timed" || socket === undefined)
      throw new Error("Missing timer or socket");
    await expect(timer).toHaveAttribute("aria-pressed", "true");
    const pauses = () => page.evaluate(() => window.musicTestPauseCount ?? 0);
    const before = await pauses();
    offline = true;
    await socket.close({ code: 1011 });
    const notice = page.locator('[role="status"]').filter({ hasText: "Reconnecting to Lar" });
    await expect(notice).toBeVisible();
    await expect.poll(() => audioSeconds(page), { timeout: 80_000 }).toBe(0);
    expect((await pausedAt(page)) - armed.target.endsAt).toBeGreaterThanOrEqual(9900);
    await expect.poll(() => platform.music.sleep.get({})).toBeNull();
    offline = false;
    await expect(notice).toBeHidden({ timeout: 30_000 });
    await expect(timer).toHaveAttribute("aria-pressed", "false");
    expect(await audioSeconds(page)).toBe(0);
    expect(await pauses()).toBe(before + 1);
    await playerOf(page).getByRole("button", { name: "Play", exact: true }).click();
    await expect.poll(() => audioSeconds(page)).toBeGreaterThan(60);
    expect(
      await page.evaluate(
        () => [...(window.musicTestMedia ?? [])].find((element) => !element.paused)?.volume,
      ),
    ).toBeGreaterThan(0);
  } finally {
    await platform.dispose();
    await context.close();
  }
};

// A sleep timer is at least a minute long, so the two people wait out the same minute.
test("a sleep timer follows a move and fades once, and pauses a browser that is offline", async ({
  browser,
  baseURL,
}) => {
  if (stack === null) return;
  await Promise.all([
    test.step("follows a move", () => sleepFollowsAMove(stack, browser, baseURL)),
    test.step("pauses offline", () => sleepPausesOffline(stack, browser, baseURL)),
  ]);
});
