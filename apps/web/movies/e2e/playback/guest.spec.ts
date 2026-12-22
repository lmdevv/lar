import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CAST_ROUTES, isReceiverCredential } from "@lar-media/contracts/cast";
import { MEDIA_ROUTES } from "@lar-media/contracts/media-playback";
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { castFake, installCastFake, receiver } from "./cast-fake";
import { createLibrary, removeLibrary, titlesByName } from "../stack/libraries";
import type { LibraryId, TitleId } from "../stack/libraries";
import { buildMediaService, startMediaService } from "../stack/media-service";
import type { MediaService } from "../stack/media-service";
import {
  NO_STACK,
  createPerson,
  reachableStack,
  setGuestAddress,
  signInClient,
  signIn,
} from "../stack/people";
import { refuseIdentityOnce, refuseQueryOnce } from "../session/identity";
import type { Client } from "../stack/people";
import {
  capture,
  encodeClip,
  episodeNfo,
  expectPlayingPast,
  movieNfo,
  offline,
  revealControls,
  showNfo,
  videoState,
  writeText,
} from "./playback-stack";

test.use({ trace: "off", screenshot: "off", video: "off" });

const stack = await reachableStack();

test.skip(stack === null, NO_STACK);

test.describe.configure({ mode: "serial" });

const SETUP_TIMEOUT_MS = 240_000;

const run = Date.now().toString(36);

const MOVIE = "Guest Movie";

const SHOW = "Guest Show";

const EPISODES = ["First Crossing", "Second Crossing"] as const;

const EPISODE_SECONDS = 60;

let workspace = "";

let media: MediaService | undefined;

let host: Client;

const libraries: Array<LibraryId> = [];

const titles = new Map<string, TitleId>();

const pages: Array<Page> = [];

const titleId = (name: string): TitleId => {
  const id = titles.get(name);

  if (id === undefined) throw new Error("Guest fixture title missing");

  return id;
};

test.beforeAll(async () => {
  if (stack === null) return;

  test.setTimeout(SETUP_TIMEOUT_MS);
  workspace = await mkdtemp(join(tmpdir(), "media-web-together-"));

  const films = join(workspace, "Films");
  const shows = join(workspace, "Shows");
  const movieFolder = join(films, `${MOVIE} (2022)`);
  const season = join(shows, `${SHOW} (2021)`, "Season 01");

  await Promise.all([
    encodeClip(join(movieFolder, `${MOVIE} (2022).mp4`), {
      seconds: 180,
      video: "h264",
      audio: [{ codec: "aac", language: "eng" }],
    }),
    writeText(
      join(movieFolder, `${MOVIE} (2022).en.srt`),
      "1\n00:00:01,000 --> 00:00:05,000\nWelcome\n",
    ),
    writeText(join(movieFolder, "movie.nfo"), movieNfo(MOVIE, 2022)),
    writeText(join(shows, `${SHOW} (2021)`, "tvshow.nfo"), showNfo(SHOW, 2021)),
    ...EPISODES.flatMap((name, index) => {
      const stem = join(season, `${SHOW} - S01E0${String(index + 1)}`);

      return [
        encodeClip(`${stem}.mp4`, {
          seconds: EPISODE_SECONDS,
          video: "h264",
          audio: [{ codec: "aac", language: "eng" }],
        }),
        writeText(`${stem}.nfo`, episodeNfo(1, index + 1, name)),
      ];
    }),
  ]);

  buildMediaService();
  media = await startMediaService(offline(stack), [workspace]);
  host = await signInClient(stack, await createPerson(stack, "guest-host"));
  await setGuestAddress(stack, `http://localhost:${stack.moviesPort}`);
  await host.platform.core.guests.configure({ enabled: true });

  libraries.push(
    await createLibrary(host.platform, { name: `Together films ${run}`, folders: [films] }),
    await createLibrary(host.platform, { name: `Together shows ${run}`, folders: [shows] }),
  );

  await Promise.all(
    libraries.map((libraryId) =>
      host.platform.core.permissions.grants.set({
        resource: { type: "library", id: libraryId },
        principal: { kind: "household" },
        level: "view",
      }),
    ),
  );

  const scanned = await Promise.all(libraries.map((id) => titlesByName(host.platform, id)));

  for (const byName of scanned) byName.forEach((id, name) => titles.set(name, id));
});

test.afterAll(async () => {
  if (stack === null) return;

  await Promise.all(pages.map((page) => page.context().close()));
  await Promise.all(libraries.map((libraryId) => removeLibrary(host.platform, libraryId)));
  await host.platform.dispose();
  await media?.stop();
  await rm(workspace, { recursive: true, force: true });
});

type Target = Parameters<Client["platform"]["core"]["guests"]["links"]["create"]>[0]["target"];

const linkFor = (
  ref: Extract<Target, { readonly kind: "item" }>["item"],
): Promise<Awaited<ReturnType<Client["platform"]["core"]["guests"]["links"]["create"]>>> =>
  host.platform.core.guests.links.create({ target: { kind: "item", item: ref } });

const openGuest = async (page: Page, url: string): Promise<void> => {
  try {
    await page.goto(url);
  } catch {
    throw new Error("Guest link navigation failed");
  }

  await expect(page.getByRole("heading", { name: "Open as a guest" })).toBeVisible();
  expect(new URL(page.url()).hash).toBe("");
  await page.getByLabel("Display name").fill("Visitor");
  await page.getByRole("button", { name: "Open", exact: true }).click();
  await expect(page).toHaveURL(/\/movies\/guest$/u);
};

const play = async (page: Page): Promise<void> => {
  await page.getByRole("button", { name: "Play", exact: true }).click();
  const press = page.getByRole("button", { name: "Play", exact: true });

  if (await press.isVisible()) await press.click();
  await expectPlayingPast(page, 1);
};

test("a guest can switch quality before the first picture arrives", async ({ page }) => {
  const link = await linkFor({ domain: "movies", ref: { type: "title", id: titleId(MOVIE) } });
  await openGuest(page, link.url);
  const first = Promise.withResolvers<void>();
  const negotiating = page.waitForRequest(`**${MEDIA_ROUTES.negotiate}`);

  await page.route(
    `**${MEDIA_ROUTES.negotiate}`,
    async (route) => {
      const response = await route.fetch();
      await first.promise;
      await route.fulfill({ response });
    },
    { times: 1 },
  );

  await page.getByRole("button", { name: "Play", exact: true }).click();

  try {
    await negotiating;
    await page.getByRole("button", { name: "Quality", exact: true }).click();
    await expect(page.getByRole("menuitemradio", { name: "Auto" })).toBeChecked();
    await page.getByRole("menuitemradio", { name: "480p" }).click();
    await expectPlayingPast(page, 1);
  } finally {
    first.resolve();
  }

  await expect(page.getByTestId("player").locator("header")).toHaveCSS("opacity", "0");
  const back = page.getByRole("button", { name: "Back to details" });
  expect(
    await back.evaluate((button) => {
      const { x, y, width, height } = button.getBoundingClientRect();

      return button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
    }),
  ).toBe(false);

  await revealControls(page);
  await page.getByRole("button", { name: "Audio, subtitles, and quality" }).click();
  await expect(page.getByRole("radio", { name: "480p" })).toBeChecked();
});

test("a movie guest plays, seeks, resumes once, and stops on revoke", async ({ page }) => {
  test.setTimeout(120_000);
  let pageErrors = 0;
  page.on("pageerror", () => {
    pageErrors += 1;
  });
  const link = await linkFor({ domain: "movies", ref: { type: "title", id: titleId(MOVIE) } });
  await openGuest(page, link.url);
  await expect(page.getByRole("heading", { name: MOVIE })).toBeVisible();
  await play(page);
  await revealControls(page);
  await page.getByRole("button", { name: "Pause", exact: true }).click();
  await page.keyboard.press("l");
  await expect.poll(async () => (await videoState(page)).currentTime).toBeGreaterThan(9);

  await Promise.all(
    ["Watch together", "Episodes", "Search", "Home", "Settings", "Download"].map((name) =>
      expect(page.getByRole("button", { name, exact: true })).toBeHidden(),
    ),
  );
  await page.reload();
  await expect(page.getByRole("heading", { name: MOVIE })).toBeVisible();

  const activity = await host.platform.core.guests.links.activity({
    linkId: link.linkId,
    paginationOpts: { numItems: 50, cursor: null },
  });

  expect(activity.page).toHaveLength(1);
  await page.goto("/settings");
  await expect(page).toHaveURL(/\/movies\/guest$/u);
  expect(pageErrors).toBe(0);
  await play(page);
  await host.platform.core.guests.links.revoke({ linkId: link.linkId });
  await expect(page.getByRole("heading", { name: "This link isn't available" })).toBeVisible();
  await expect(page.getByTestId("player-video")).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole("heading", { name: "This link isn't available" })).toBeVisible();
});

test("a guest with a clock past the link expiry keeps watching until the server ends the link", async ({
  page,
}) => {
  const link = await linkFor({ domain: "movies", ref: { type: "title", id: titleId(MOVIE) } });
  await openGuest(page, link.url);
  await expect(page.getByRole("heading", { name: MOVIE })).toBeVisible();
  await page.clock.setFixedTime(new Date(link.expiresAt + 60_000));
  await page.reload();
  await expect(page.getByRole("heading", { name: MOVIE })).toBeVisible();
  await play(page);
  await host.platform.core.guests.links.revoke({ linkId: link.linkId });
  await expect(page.getByRole("heading", { name: "This link isn't available" })).toBeVisible();
  await expect(page.getByTestId("player-video")).toHaveCount(0);
});

test("a guest whose identity check fails can try again and keep watching", async ({ page }) => {
  const link = await linkFor({ domain: "movies", ref: { type: "title", id: titleId(MOVIE) } });
  await openGuest(page, link.url);
  await expect(page.getByRole("heading", { name: MOVIE })).toBeVisible();
  const refusals = await refuseIdentityOnce(page, "internal");
  await page.reload();
  await expect.poll(refusals).toBe(1);
  await expect(page.getByRole("heading", { name: "Can't reach the server" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "This link isn't available" })).toHaveCount(0);
  await page.getByRole("button", { name: "Try again", exact: true }).click();
  await expect(page.getByRole("heading", { name: MOVIE })).toBeVisible();
  await expect(page).toHaveURL(/\/movies\/guest$/u);
});

test("a guest whose shared item fails to load can try again", async ({ page }) => {
  const link = await linkFor({ domain: "movies", ref: { type: "title", id: titleId(MOVIE) } });
  await openGuest(page, link.url);
  await expect(page.getByRole("heading", { name: MOVIE })).toBeVisible();
  const refusals = await refuseQueryOnce(page, "movies/playback:get", "internal");
  await page.reload();
  await expect.poll(refusals).toBe(1);
  await expect(page.getByRole("heading", { name: "Can't reach the server" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "This link isn't available" })).toHaveCount(0);
  await page.getByRole("button", { name: "Try again", exact: true }).click();
  await expect(page.getByRole("heading", { name: MOVIE })).toBeVisible();
});

test("a guest whose link lookup fails after opening can try again", async ({ page }) => {
  const link = await linkFor({ domain: "movies", ref: { type: "title", id: titleId(MOVIE) } });
  const refusals = await refuseQueryOnce(page, "core/guests:current", "internal");
  await page.goto(link.url);
  await page.getByLabel("Display name").fill("Visitor");
  await page.getByRole("button", { name: "Open", exact: true }).click();
  await expect.poll(refusals).toBe(1);
  await expect(page.getByRole("heading", { name: "Can't reach the server" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "This link isn't available" })).toHaveCount(0);
  await page.getByRole("button", { name: "Try again", exact: true }).click();
  await expect(page).toHaveURL(/\/movies\/guest$/u);
  await expect(page.getByRole("heading", { name: MOVIE })).toBeVisible();
});

test("a show lists episodes, but episode and file links cannot reach siblings", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const showId = titleId(SHOW);
  const link = await linkFor({ domain: "movies", ref: { type: "title", id: showId } });
  const context = await browser.newContext();
  const page = await context.newPage();
  pages.push(page);
  await openGuest(page, link.url);
  await expect(page.getByRole("region", { name: "Episodes" })).toContainText(EPISODES[1]);
  await page.getByRole("button", { name: new RegExp(EPISODES[0], "u") }).click();
  await expectPlayingPast(page, 1);
  await revealControls(page);
  await page.getByRole("button", { name: "Back to details", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: SHOW })).toBeVisible();
  await expect(page.getByRole("region", { name: "Episodes" })).toContainText(EPISODES[1]);
  await expect(page.getByRole("heading", { name: new RegExp(EPISODES[0], "u") })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Play", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: new RegExp(EPISODES[1], "u") }).click();
  await expectPlayingPast(page, 1);

  const episodes = await host.platform.movies.playback.episodes({
    titleId: showId,
    seasonNumber: 1,
    paginationOpts: { numItems: 50, cursor: null },
  });

  const first = episodes.page[0];

  if (first === undefined) throw new Error("Guest episode fixture missing");

  const details = await host.platform.movies.playback.get({
    item: { type: "episode", id: first.id },
  });

  const file = details.versions[0];

  if (file === undefined) throw new Error("Guest file fixture missing");

  await Promise.all(
    [{ type: "episode", id: first.id } as const, { type: "file", id: file.id } as const].map(
      async (ref) => {
        const single = await linkFor({ domain: "movies", ref });
        const soloContext = await browser.newContext();
        const solo = await soloContext.newPage();
        pages.push(solo);
        await openGuest(solo, single.url);
        await expect(solo.getByRole("region", { name: "Episodes" })).toHaveCount(0);
        await expect(solo.getByText(EPISODES[1], { exact: true })).toHaveCount(0);
        await play(solo);
        await revealControls(solo);
        await expect(solo.getByRole("button", { name: "Episodes", exact: true })).toBeHidden();
        await solo.goto(`/movies/title/${showId}`);
        await expect(solo).toHaveURL(/\/movies\/guest$/u);
        await expect(solo.getByRole("region", { name: "Episodes" })).toHaveCount(0);
        await solo.getByRole("button", { name: "Leave", exact: true }).click();
        await expect(solo.getByRole("heading", { name: "Sign in." })).toBeVisible();
      },
    ),
  );
});

for (const path of [
  "/invite#mi_invalid.secret",
  "/reset#mr_invalid.secret",
  "/device?code=ABCD-EFGH",
]) {
  test(`a guest keeps the ${path.split("#")[0]} entrance`, async ({ page }) => {
    const link = await linkFor({ domain: "movies", ref: { type: "title", id: titleId(MOVIE) } });
    await openGuest(page, link.url);

    await page.goto(path);
    await expect
      .poll(() => `${new URL(page.url()).pathname}${new URL(page.url()).search}`)
      .toBe(path.split("#")[0]);
    await expect(page.locator("main")).not.toBeEmpty();
    await expect(page.getByRole("heading", { name: MOVIE })).toHaveCount(0);
    expect(new URL(page.url()).hash).toBe("");
  });
}

test("a new household session wins a guest redemption race without retrying it", async ({
  page,
  context,
}) => {
  if (stack === null) return;
  const person = await createPerson(stack, "guest-race", "member");
  await signIn(page, person);
  const link = await linkFor({ domain: "movies", ref: { type: "title", id: titleId(MOVIE) } });
  await page.goto(link.url).catch(() => {
    throw new Error("Guest navigation failed");
  });
  await page.getByRole("button", { name: "Continue as a guest" }).click();
  await page.getByLabel("Display name").fill("Visitor");
  const arrived = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let redemptions = 0;
  await page.route("**/api/auth/sign-in", async (route) => {
    redemptions += 1;
    const response = await route.fetch();
    arrived.resolve();
    await release.promise;
    await route.fulfill({ response });
  });
  await page.getByRole("button", { name: "Open", exact: true }).click();
  await arrived.promise;
  const other = await context.newPage();
  await other.goto("/home");
  await other.getByRole("button", { name: "Sign out", exact: true }).click();
  await expect(other.getByLabel("Username")).toBeVisible();
  await signIn(other, person);
  await expect(other).toHaveURL(/\/home$/u);
  release.resolve();
  await expect(page.getByRole("heading", { name: "Someone else signed in here" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Open", exact: true })).toHaveCount(0);
  expect(redemptions).toBe(1);

  const activity = await host.platform.core.guests.links.activity({
    linkId: link.linkId,
    paginationOpts: { numItems: 50, cursor: null },
  });

  expect(activity.page).toHaveLength(1);
  await page.getByRole("button", { name: "Leave", exact: true }).click();
  await expect(page.getByRole("heading", { name: `Hi, ${person.username}.` })).toBeVisible();
  await other.reload();
  await expect(other.getByRole("heading", { name: `Hi, ${person.username}.` })).toBeVisible();
});

test("music returns a movie guest to exactly its shared item", async ({ page }) => {
  if (stack === null) return;
  const errors: Array<string> = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const link = await linkFor({ domain: "movies", ref: { type: "title", id: titleId(MOVIE) } });
  await openGuest(page, link.url);
  await expect(page.getByRole("heading", { name: MOVIE })).toBeVisible();
  await page.goto("/music/");
  await expect(page).toHaveURL(/\/movies\/guest$/u);
  expect(errors).toEqual([]);
  await expect(page.getByRole("heading", { name: MOVIE })).toBeVisible();
  await expect(page.getByRole("link", { name: "Search", exact: true })).toHaveCount(0);
});

const playOnPhone = async (page: Page) => {
  const link = await linkFor({ domain: "movies", ref: { type: "title", id: titleId(MOVIE) } });
  await openGuest(page, link.url);
  await play(page);
  await page.addStyleTag({
    content: 'button[aria-label="Open TanStack Router Devtools"] { display: none !important }',
  });

  return link;
};

const holdCast = async (page: Page) => {
  await page.getByRole("button", { name: "Watch on TV" }).tap();
  await page.waitForFunction("Boolean(window.__castFake)");
  await castFake(page, "devicesAppear");
  await castFake(page, "holdLoad");
  await page.getByRole("button", { name: /Chromecast/u }).tap();
  await expect.poll(async () => (await receiver(page)).loads.length).toBe(1);
};

const recordVideoPolicy = (): void => {
  const source = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "src");

  if (source?.set === undefined) throw new Error("Missing video source setter");

  Object.defineProperty(HTMLVideoElement.prototype, "src", {
    ...source,
    set(this: HTMLVideoElement, url: string) {
      this.dataset.airplayAtLoad = this.getAttribute("x-webkit-airplay") ?? "unset";
      this.dataset.remoteDisabledAtLoad = String(this.disableRemotePlayback);
      source.set?.call(this, url);
    },
  });
};

test.describe("guest TV controls", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 393, height: 710 } });

  test("a guest drives a Chromecast, returns to the phone and loses access on revoke", async ({
    page,
  }) => {
    await installCastFake(page);
    const link = await playOnPhone(page);
    const watch = page.getByRole("button", { name: "Watch on TV" });
    await watch.tap();
    await expect(page.getByText(/same Wi-Fi/u)).toBeVisible();
    await page.waitForFunction("Boolean(window.__castFake)");
    await castFake(page, "devicesAppear");
    const cast = page.getByRole("button", { name: /Chromecast/u });
    await cast.tap();
    const tv = page.getByText("Playing on Living Room TV");
    await expect(tv).toBeVisible();
    await capture(page, "guest-remote");

    const checkRemote = async (width: number) => {
      await page.setViewportSize({ width, height: 240 });
      await expect(page.getByRole("button", { name: "Volume up" })).toBeInViewport({ ratio: 1 });
      await expect(page.getByRole("button", { name: "Back 10 seconds" })).toBeInViewport({
        ratio: 1,
      });
      const stop = page.getByRole("button", { name: "Stop casting" });
      await stop.scrollIntoViewIfNeeded();
      await expect(stop).toBeInViewport({ ratio: 1 });
    };

    await checkRemote(320);
    await checkRemote(280);
    await page.setViewportSize({ width: 393, height: 710 });
    await page.getByRole("button", { name: "Volume down" }).tap();
    await expect
      .poll(async () => (await receiver(page)).commands)
      .toContainEqual(["setVolumeLevel", 0.95]);
    await expect.poll(async () => (await receiver(page)).playerState).toBe("PLAYING");
    const tvUrl = (await receiver(page)).media;

    if (tvUrl === null) throw new Error("No movie on the receiver");
    expect(isReceiverCredential(new URL(tvUrl).searchParams.get("ticket") ?? "")).toBe(true);
    expect((await receiver(page)).fetches[0]?.status).toBe(206);
    await page.getByRole("button", { name: "Pause", exact: true }).tap();
    await expect.poll(async () => (await receiver(page)).isPaused).toBe(true);
    await page.getByRole("button", { name: "Forward 10 seconds" }).tap();
    await expect.poll(async () => (await receiver(page)).currentTime).toBeGreaterThan(10);
    await page.getByRole("button", { name: "Play", exact: true }).tap();
    await expect.poll(async () => (await receiver(page)).isPaused).toBe(false);
    await castFake(page, "buffer");
    await expect(page.getByText("Buffering on Living Room TV")).toBeVisible();
    await expect(page.getByRole("button", { name: "Close player" })).toBeInViewport();
    await page.getByRole("button", { name: "Stop casting" }).tap();
    await expect(tv).toBeHidden();
    await expectPlayingPast(page, 10);
    await watch.tap();
    await cast.tap();
    await expect(tv).toBeVisible();
    const url = (await receiver(page)).media;

    if (url === null) throw new Error("No movie after reconnect");
    await host.platform.core.guests.links.revoke({ linkId: link.linkId });
    await expect(page.getByRole("heading", { name: "This link isn't available" })).toBeVisible();
    await expect
      .poll(() =>
        page.evaluate(async (source) => {
          const response = await fetch(source, { headers: { Range: "bytes=0-10" } });

          return response.status;
        }, url),
      )
      .toBe(410);
  });

  test("the TV applies a subtitle chosen while connecting", async ({ page }) => {
    await installCastFake(page);
    await playOnPhone(page);
    await holdCast(page);
    await page.getByRole("button", { name: "Audio, subtitles, and quality" }).tap();
    await page
      .getByRole("radiogroup", { name: "Subtitles" })
      .getByRole("radio", { name: "English" })
      .tap();
    await castFake(page, "releaseLoad");
    await expect.poll(async () => (await receiver(page)).trackChanges.at(-1)).toEqual([1]);
  });

  test("canceling a pending cast resumes immediately and ignores the late load", async ({
    page,
  }) => {
    await installCastFake(page);
    await playOnPhone(page);
    await page.getByRole("button", { name: "Forward 10 seconds" }).tap();
    await expectPlayingPast(page, 10);
    await holdCast(page);
    await page.getByRole("button", { name: "Watch on TV" }).tap();
    await page.getByRole("button", { name: /Cancel casting/u }).tap();
    await expectPlayingPast(page, 10);
    const resumed = (await videoState(page)).currentTime;
    await castFake(page, "releaseLoad");
    await expectPlayingPast(page, resumed + 1);
  });

  test("closing a pending cast stops a movie the TV accepts late", async ({ page }) => {
    await installCastFake(page);
    await playOnPhone(page);
    await holdCast(page);
    await page.getByRole("button", { name: "Close player" }).tap();
    await expect(page.getByRole("heading", { name: MOVIE })).toBeVisible();
    await castFake(page, "releaseLoad");
    await expect.poll(async () => (await receiver(page)).commands.at(-1)?.[0]).toBe("stop");
    expect((await receiver(page)).media).toBeNull();
  });

  test("a guest can still play locally when receiver credentials are unavailable", async ({
    page,
  }) => {
    await page.addInitScript(recordVideoPolicy);
    await page.route(`**${CAST_ROUTES.receiver}`, (route) => route.fulfill({ status: 403 }));
    await playOnPhone(page);
    const video = page.getByTestId("player-video");
    await expect(video).toHaveAttribute("data-airplay-at-load", "deny");
    await expect(video).toHaveAttribute("data-remote-disabled-at-load", "true");
    await expect(video).toHaveAttribute("x-webkit-airplay", "deny");
    await expect(video).toHaveJSProperty("disableRemotePlayback", true);
  });

  test("an unanswered TV credential request does not block local playback", async ({ page }) => {
    const release = Promise.withResolvers<void>();
    const pending = page.waitForRequest(`**${CAST_ROUTES.receiver}`);

    await page.route(`**${CAST_ROUTES.receiver}`, async (route) => {
      await release.promise;
      await route.abort();
    });

    try {
      await playOnPhone(page);
      await pending;
      await expect(page.getByTestId("player-video")).toHaveJSProperty(
        "disableRemotePlayback",
        true,
      );
    } finally {
      release.resolve();
    }
  });

  test("a shared show keeps its connected TV for the next episode", async ({ page }) => {
    await installCastFake(page);
    const link = await linkFor({ domain: "movies", ref: { type: "title", id: titleId(SHOW) } });
    await openGuest(page, link.url);
    await page.getByRole("button", { name: new RegExp(EPISODES[0], "u") }).tap();
    await expectPlayingPast(page, 1);
    await page.getByRole("button", { name: "Watch on TV" }).tap();
    await page.waitForFunction("Boolean(window.__castFake)");
    await castFake(page, "devicesAppear");
    await page.getByRole("button", { name: /Chromecast/u }).tap();
    await expect(page.getByText("Playing on Living Room TV")).toBeVisible();
    await page.getByRole("button", { name: "Close player" }).tap();
    await page.getByRole("button", { name: new RegExp(EPISODES[1], "u") }).tap();
    await expect(page.getByText("Playing on Living Room TV")).toBeVisible();
    await expect.poll(async () => (await receiver(page)).loads.at(-1)?.title).toBe(EPISODES[1]);
  });

  test("iPhone full screen can use the WebKit video player without document full screen", async ({
    page,
  }) => {
    await page.addInitScript(() => {
      for (const key of ["fullscreenElement", "fullscreenEnabled", "exitFullscreen"]) {
        Object.defineProperty(document, key, { value: undefined });
      }

      Object.defineProperty(HTMLVideoElement.prototype, "webkitEnterFullscreen", {
        value(this: HTMLVideoElement) {
          this.setAttribute("data-entered", "true");
        },
      });
    });
    await playOnPhone(page);
    await page.getByRole("button", { name: "Full screen" }).tap();
    await expect(page.getByTestId("player-video")).toHaveAttribute("data-entered", "true");
  });

  test("AirPlay stays accessible without discovery and only shows a remote for video", async ({
    page,
  }) => {
    await page.addInitScript(recordVideoPolicy);
    await page.addInitScript(() => {
      Object.defineProperty(HTMLVideoElement.prototype, "webkitShowPlaybackTargetPicker", {
        value(this: HTMLVideoElement) {
          this.dataset.picker = "opened";
        },
      });
      Object.defineProperty(HTMLVideoElement.prototype, "webkitEnterFullscreen", {
        value(this: HTMLVideoElement) {
          this.dataset.fullscreen = "opened";
        },
      });
    });
    await playOnPhone(page);
    const video = page.getByTestId("player-video");
    await expect(video).toHaveAttribute("data-airplay-at-load", "allow");
    await expect(video).toHaveAttribute("data-remote-disabled-at-load", "false");
    await page.getByRole("button", { name: "Watch on TV" }).tap();
    await page.getByRole("button", { name: /^AirPlay/u }).tap();
    await expect(video).toHaveAttribute("data-picker", "opened");
    await expect(page.getByText("Video is on this device")).toBeVisible();
    await expect(page.getByText("Playing on AirPlay")).toBeHidden();
    await page.getByRole("button", { name: /Open Safari player/u }).tap();
    await expect(video).toHaveAttribute("data-fullscreen", "opened");
    await video.evaluate((element) => {
      Object.defineProperty(element, "webkitCurrentPlaybackTargetIsWireless", { value: true });
      element.dispatchEvent(new Event("webkitendfullscreen"));
    });
    await expect(page.getByText("Playing on AirPlay")).toBeVisible();
  });

  test("AirPlay uses the browser picker and stays controllable after rotation", async ({
    page,
  }) => {
    await page.addInitScript(() => {
      Object.defineProperty(HTMLVideoElement.prototype, "webkitShowPlaybackTargetPicker", {
        value(this: HTMLVideoElement) {
          Object.defineProperty(this, "webkitCurrentPlaybackTargetIsWireless", {
            configurable: true,
            value: this.webkitCurrentPlaybackTargetIsWireless !== true,
          });
          this.dispatchEvent(new Event("webkitcurrentplaybacktargetiswirelesschanged"));
        },
      });
    });
    await playOnPhone(page);
    const video = page.getByTestId("player-video");
    await expect(video).toHaveAttribute("x-webkit-airplay", "allow");
    await expect(video).toHaveJSProperty("disableRemotePlayback", false);

    const sources = await video.evaluate((element) =>
      element instanceof HTMLVideoElement
        ? [
            element.currentSrc,
            ...Array.from(element.querySelectorAll("track"), (track) => track.src),
          ]
        : [],
    );

    expect(sources).toHaveLength(2);
    expect(
      sources.every((url) => isReceiverCredential(new URL(url).searchParams.get("ticket") ?? "")),
    ).toBe(true);
    await video.evaluate((element) =>
      element.dispatchEvent(
        Object.assign(new Event("webkitplaybacktargetavailabilitychanged"), {
          availability: "available",
        }),
      ),
    );
    await page.getByRole("button", { name: "Watch on TV" }).tap();
    await page.getByRole("button", { name: /AirPlay/u }).tap();
    await page.setViewportSize({ width: 1024, height: 768 });
    await expect(page.getByText("Playing on AirPlay")).toBeVisible();
    await page.getByRole("button", { name: "Pause", exact: true }).tap();
    await expect(video).toHaveJSProperty("paused", true);
    await page.getByRole("button", { name: "Change device" }).tap();
    await expect(page.getByText("Playing on AirPlay")).toBeHidden();
    await expect(page.getByRole("button", { name: "Watch on TV" })).toBeVisible();
  });

  test("controls and track choices fit zoomed phones and tablets", async ({ page }) => {
    await playOnPhone(page);
    await page.getByRole("button", { name: "Pause", exact: true }).tap();

    const checkLayout = async (width: number, height: number) => {
      await page.setViewportSize({ width, height });
      const player = page.getByTestId("player");
      const tracks = "Audio, subtitles, and quality";

      await Promise.all(
        ["Watch on TV", "Play", "Full screen", tracks].map((name) =>
          expect(player.getByRole("button", { name, exact: true })).toBeInViewport({ ratio: 1 }),
        ),
      );
      await expect(player.getByRole("button", { name: /^Playback speed/u })).toBeInViewport({
        ratio: 1,
      });

      const scrubber = player.locator('[data-slot="scrubber"]');

      await expect(scrubber).toBeInViewport({ ratio: 1 });
      await expect(scrubber.getByRole("slider", { name: "Seek" })).toBeEnabled();
      await expect(player.getByRole("slider", { name: "Brightness" })).toHaveCount(0);
      await expect(player.getByRole("slider", { name: "Volume" })).toHaveCount(0);
      await expect(player.getByRole("button", { name: "Volume up" })).toHaveCount(0);
      await capture(page, `guest-player-${String(width)}`);
      await player.getByRole("button", { name: tracks }).tap();
      const sheet = page.getByRole("dialog", { name: tracks });

      await expect(sheet).toHaveCSS("opacity", "1");
      await capture(page, `guest-tracks-${String(width)}`);

      const checkGroup = async (name: string) => {
        const option = sheet.getByRole("radiogroup", { name }).getByRole("radio").first();

        await option.evaluate((node) => node.scrollIntoView({ block: "center" }));
        await expect(option).toBeInViewport({ ratio: 1 });
      };

      await checkGroup("Audio");
      await checkGroup("Subtitles");
      await checkGroup("Quality");
      await sheet.getByRole("button", { name: "Close", exact: true }).tap();
      await expect(sheet).toBeHidden();
    };

    await checkLayout(393, 710);
    await checkLayout(852, 329);
    await checkLayout(320, 530);
    await checkLayout(568, 240);
    await checkLayout(280, 415);
    await checkLayout(1024, 768);
  });
});
