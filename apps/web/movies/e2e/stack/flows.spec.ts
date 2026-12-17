import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test } from "@playwright/test";
import type { BrowserContext, Page } from "@playwright/test";

import { clientErrors } from "./client-errors";
import { generateFixtureLibrary } from "./fixture-library";
import { createLibrary, removeLibrary, scanStatus, waitForScan } from "./libraries";
import type { LibraryId } from "./libraries";
import { buildMediaService, startMediaService } from "./media-service";
import type { MediaService } from "./media-service";
import {
  NO_STACK,
  createPerson,
  moviesPath,
  reachableStack,
  signIn,
  signInClient,
  signedInPage,
} from "./people";
import type { Client, Person } from "./people";

const stack = await reachableStack();

test.skip(stack === null, NO_STACK);

test.describe.configure({ mode: "serial" });

const run = Date.now().toString(36);

const mod = process.platform === "darwin" ? "Meta" : "Control";

const SETUP_TIMEOUT_MS = 180_000;

const SCAN_TIMEOUT_MS = 60_000;

let context: BrowserContext;

let page: Page;

let media: MediaService | undefined;

let admin: Client | undefined;

let person: Person | undefined;

let workspace = "";

let libraryRoot = "";

let nasRoot = "";

const libraries: Array<LibraryId> = [];

test.beforeAll(async ({ browser }) => {
  if (stack === null) return;

  test.setTimeout(SETUP_TIMEOUT_MS);
  workspace = await mkdtemp(join(tmpdir(), "media-web-e2e-"));
  libraryRoot = join(workspace, "library");
  nasRoot = join(workspace, "nas");
  await mkdir(libraryRoot, { recursive: true });
  await generateFixtureLibrary(browser, join(libraryRoot, "Movies"), join(nasRoot, "Shows"));
  buildMediaService();
  person = await createPerson(stack, "admin");
  admin = await signInClient(stack, person);
  context = await browser.newContext();
  page = await context.newPage();
  await signIn(page, person);
});

test.afterAll(async () => {
  if (stack === null) return;

  await context.close();

  if (admin !== undefined) {
    const { platform } = admin;

    await Promise.all(libraries.map((libraryId) => removeLibrary(platform, libraryId)));
    await platform.dispose();
  }

  await media?.stop();
  await rm(workspace, { recursive: true, force: true });
});

const signedIn = (): Client => {
  if (admin === undefined) throw new Error("The admin did not sign in");

  return admin;
};

const restartMedia = async (roots: ReadonlyArray<string>): Promise<void> => {
  if (stack === null) return;

  await media?.stop();
  media = await startMediaService(stack, roots);
};

const openMenu = async (target: Page): Promise<void> => {
  await expect(target.getByRole("button", { name: "Search", exact: true })).toBeVisible();
  await target.keyboard.press(`${mod}+k`);
  await expect(target.getByRole("combobox")).toBeFocused();
};

const capture = async (target: Page, name: string): Promise<void> => {
  const folder = process.env["E2E_SCREENSHOTS"];

  if (folder === undefined || folder === "") return;

  await target.waitForLoadState("networkidle");
  await target.waitForTimeout(400);

  await target.getByRole("button", { name: /TanStack Router/u }).evaluateAll((buttons) => {
    for (const button of buttons) {
      if (button instanceof HTMLElement) button.style.visibility = "hidden";
    }
  });

  await target.screenshot({ path: `${folder}/${name}.png` });
};

test("a new library waits for the media service in the corner card, then fills Home", async () => {
  const { platform } = signedIn();
  const name = `Movies ${run}`;

  await page.goto(moviesPath());

  libraries.push(
    await createLibrary(platform, { name, folders: [join(libraryRoot, "Movies")] }, false),
  );

  const toast = page.getByRole("region", { name: "Library scan" });

  await expect(toast).toContainText(`Scanning ${name}`);
  await expect(toast).toContainText("Waiting for the media service");
  await capture(page, "05-07-scanning");

  await restartMedia([libraryRoot]);
  await expect(toast).toHaveCount(0, { timeout: 30_000 });
  await expect(
    page.getByRole("region", { name: "Recently added" }).getByRole("link", { name: "Arrival" }),
  ).toBeVisible();
});

test("a scan of a folder the media service may not read fails, and succeeds once it may", async () => {
  const { platform } = signedIn();
  const shows = join(nasRoot, "Shows");

  const libraryId = await createLibrary(
    platform,
    { name: `Shows ${run}`, folders: [shows] },
    false,
  );

  libraries.push(libraryId);

  await expect
    .poll(() => scanStatus(platform, libraryId), { timeout: SCAN_TIMEOUT_MS })
    .toBe("failed");
  expect((await platform.core.libraries.get({ libraryId })).scan?.error).toContain(
    "outside LIBRARY_ROOTS",
  );

  await restartMedia([libraryRoot, nasRoot]);
  await platform.core.libraries.scan({ libraryId });
  await waitForScan(platform, libraryId);
});

test("home shows the library; a title opens, joins My List, and the keyboard navigates", async () => {
  await page.goto(moviesPath());

  const recent = page.getByRole("region", { name: "Recently added" });

  await expect(recent.getByRole("link", { name: "Arrival" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Shows" })).toBeVisible();
  await capture(page, "05-01-home");

  await recent.getByRole("link", { name: "Arrival" }).click();
  await expect(page.getByRole("heading", { name: "ARRIVAL" })).toBeVisible();
  await expect(page.getByText("PG-13", { exact: true })).toBeVisible();
  await expect(page.getByText("HEVC", { exact: true })).toBeVisible();
  await capture(page, "05-02-movie");

  await page.getByRole("button", { name: "Add to My List" }).click();
  await expect(page.getByRole("button", { name: "Remove from My List" })).toBeVisible();

  await page.keyboard.press("g");
  await page.keyboard.press("l");
  await expect(page).toHaveURL(/\/movies\/my-list$/u);
  await expect(page.getByRole("link", { name: /Arrival/u })).toBeVisible();

  await page.keyboard.press("g");
  await page.keyboard.press("s");
  await expect(page).toHaveURL(/\/movies\/shows$/u);
  await page.getByRole("link", { name: /Severance/u }).click();
  await expect(page.getByRole("region", { name: "Episodes" })).toBeVisible();
  await expect(page.getByText("Good News About Hell", { exact: true })).toBeVisible();
  await capture(page, "05-03-show");

  await openMenu(page);
  await capture(page, "12-01-menu");
  await page.getByRole("combobox").fill("Dune");
  await expect(
    page.getByRole("group", { name: "Titles" }).getByRole("option", { name: /Dune Part Two/u }),
  ).toBeVisible();
  await capture(page, "12-02-menu-search");
  await page.getByRole("combobox").fill("movies");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/movies\/movies$/u);
  await expect(page.getByRole("link", { name: /Sicario/u })).toBeVisible();
});

interface Section {
  readonly label: string;
  readonly path: string;
}

const HOME: Section = { label: "Home", path: "/" };

const MOVIES: Section = { label: "Movies", path: "/movies" };

const SHOWS: Section = { label: "Shows", path: "/shows" };

const SECTIONS: ReadonlyArray<Section> = [
  HOME,
  MOVIES,
  SHOWS,
  { label: "My List", path: "/my-list" },
];

const NARROW = { width: 390, height: 844 };

const DESKTOP = { width: 1440, height: 900 };

const NAVIGATION_TIMEOUT_MS = 120_000;

const sectionLink = (section: Section) =>
  page
    .getByRole("navigation", { name: "Sections" })
    .getByRole("link", { name: section.label, exact: true });

const sectionUrl = (section: Section): RegExp => new RegExp(`${moviesPath(section.path)}$`, "u");

const expectSection = async (section: Section, step: string): Promise<void> => {
  await expect.soft(page, step).toHaveURL(sectionUrl(section));
  await expect.soft(sectionLink(section), step).toHaveAttribute("aria-current", "page");
};

const navigates = async (
  from: Section,
  to: Section,
  how: string,
  go: () => Promise<void>,
): Promise<void> => {
  await page.goto(moviesPath(from.path));
  await expect(sectionLink(from)).toHaveAttribute("aria-current", "page");
  await go();
  await expectSection(to, `${from.label} → ${to.label} by ${how}`);
};

const inOrder = <T>(items: ReadonlyArray<T>, step: (item: T) => Promise<void>): Promise<void> =>
  items.reduce(async (previous, item) => {
    await previous;
    await step(item);
  }, Promise.resolve());

test("every section opens from every other by the top bar, keys, the menu, and Back", async () => {
  test.setTimeout(NAVIGATION_TIMEOUT_MS);

  await inOrder(SECTIONS, (from) =>
    inOrder(
      SECTIONS.filter((to) => to !== from),
      (to) => navigates(from, to, "the top bar", () => sectionLink(to).click()),
    ),
  );

  await inOrder([MOVIES, SHOWS], async (from) => {
    await navigates(from, HOME, "g h", async () => {
      await page.keyboard.press("g");
      await page.keyboard.press("h");
    });

    await navigates(from, HOME, "the command menu", async () => {
      await openMenu(page);
      await page
        .getByRole("group", { name: "Go to" })
        .getByRole("option", { name: /^Home/u })
        .click();
    });

    await page.goto(moviesPath(HOME.path));
    await sectionLink(from).click();
    await expect(page).toHaveURL(sectionUrl(from));
    await page.goBack();
    await expectSection(HOME, `${from.label} → Home by Back`);
  });

  await page.setViewportSize(NARROW);
  await inOrder([MOVIES, SHOWS], (from) =>
    navigates(from, HOME, "the top bar at narrow width", () => sectionLink(HOME).click()),
  );
  await page.setViewportSize(DESKTOP);
});

test("a title card's own menu opens by right click, the Menu key, and Shift+F10", async () => {
  await page.goto(moviesPath());

  const arrival = page.getByRole("region", { name: "Recently added" }).getByRole("link", {
    name: "Arrival",
  });

  const menu = page.getByRole("menu");

  await arrival.click({ button: "right" });
  await expect(menu.getByRole("menuitem")).toHaveText([
    "Play",
    "Remove from My List",
    "Mark as watched",
    "Go to title",
  ]);
  await capture(page, "05-04-title-menu");
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);

  await arrival.focus();
  await page.keyboard.press("Shift+F10");
  await expect(menu).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(arrival).toBeFocused();

  await page.keyboard.press("ContextMenu");
  await menu.getByRole("menuitem", { name: "Remove from My List" }).click();
  await expect(page.getByText("Removed Arrival from My List")).toBeVisible();

  await arrival.click({ button: "right" });
  await menu.getByRole("menuitem", { name: "Mark as watched" }).click();
  await expect(page.getByText("Marked Arrival as watched")).toBeVisible();

  await arrival.click({ button: "right" });
  await expect(menu.getByRole("menuitem")).toHaveText([
    "Play",
    "Add to My List",
    "Mark as unwatched",
    "Go to title",
  ]);
  await menu.getByRole("menuitem", { name: "Go to title" }).click();
  await expect(page.getByRole("heading", { name: "ARRIVAL" })).toBeVisible();
});

test("a kid limited to PG finds what they may see and nothing rated above it", async ({
  browser,
}) => {
  if (stack === null) return;

  const { platform } = signedIn();
  const kid = await createPerson(stack, "kid", "member");
  const kidClient = await signInClient(stack, kid);
  const { userId } = await kidClient.platform.core.auth.sessions.current();

  await kidClient.platform.dispose();

  await platform.core.restrictions.set({
    userId,
    restrictions: { maxMovieAge: 7, hideUnrated: false, hideExplicitMusic: false, libraries: null },
  });
  await Promise.all(
    libraries.map((libraryId) =>
      platform.core.permissions.grants.set({
        resource: { type: "library", id: libraryId },
        principal: { kind: "user", userId },
        level: "view",
      }),
    ),
  );

  const tab = await signedInPage(browser, kid);

  try {
    await tab.goto(moviesPath());
    await openMenu(tab);
    await tab.getByRole("combobox").fill("Totoro");
    await expect(
      tab
        .getByRole("group", { name: "Titles" })
        .getByRole("option", { name: /My Neighbor Totoro/u }),
    ).toBeVisible();
    await capture(tab, "06-02-kids-results");

    await tab.getByRole("combobox").fill("Sicario");
    await expect(tab.getByRole("group", { name: "Titles" })).toHaveCount(0);
    await tab.keyboard.press("Escape");

    await tab.goto(moviesPath(`/search?q=${encodeURIComponent("Sicario")}`));
    await expect(tab.getByRole("heading", { name: "No results for “Sicario”" })).toBeVisible();
    await capture(tab, "06-03-no-results");
  } finally {
    await tab.context().close();
  }
});

test("app errors reach the server's log while signed in, never while signed out", async ({
  browser,
}) => {
  if (stack === null) return;

  const { platform } = signedIn();
  const signedOut = await browser.newContext();
  const stranger = await signedOut.newPage();
  const strangerReports: Array<string> = [];

  stranger.on("request", (request) => {
    if (request.url().includes("/api/client-errors")) strangerReports.push(request.url());
  });

  await stranger.goto(moviesPath());
  await expect(stranger).toHaveURL(/\/$/u);
  await expect(stranger.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
  await stranger.evaluate((message) => {
    void Promise.reject(new Error(message));
  }, `signed-out-${run}`);

  await page.goto(moviesPath("/dev/crash"));
  await expect(page.getByRole("heading", { name: "Something went wrong" })).toBeVisible();
  await page.evaluate((message) => {
    void Promise.reject(new Error(message));
  }, `signed-in-${run}`);

  const reported = async () => clientErrors(stack.mediaUrl, await platform.session.accessToken());

  await expect
    .poll(reported)
    .toEqual(
      expect.arrayContaining([
        "movies route This screen crashed on purpose",
        `movies unhandled-rejection signed-in-${run}`,
      ]),
    );
  expect((await reported()).join("\n")).not.toContain(`signed-out-${run}`);
  expect(strangerReports).toStrictEqual([]);
  await signedOut.close();
});
