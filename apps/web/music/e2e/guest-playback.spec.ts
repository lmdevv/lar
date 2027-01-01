import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import type { PlatformSdk } from "@lar-media/sdk/promise";
import { Schema } from "effect";

import { audioSeconds, watchMedia } from "./audio";
import { FIRST_SONG, SECOND_SONG, startMediaService, writeMusicLibrary } from "./media-service";
import type { MediaService } from "./media-service";
import {
  NO_STACK,
  addHouseholdLibrary,
  createPerson,
  reachableStack,
  setGuestAddress,
  signIn,
  signInClient,
} from "./people";
import type { Person } from "./people";

test.use({ trace: "off", screenshot: "off", video: "off" });

test.describe.configure({ mode: "serial" });

const stack = await reachableStack();

test.skip(stack === null, NO_STACK);

let media: MediaService | undefined;

let folder = "";

let title = "";

let host: PlatformSdk;

let person: Person;

let album: Awaited<ReturnType<PlatformSdk["music"]["albums"]["list"]>>["page"][number];

let songs: Awaited<ReturnType<PlatformSdk["music"]["albums"]["tracks"]>>["page"];

let policy: Awaited<ReturnType<PlatformSdk["core"]["guests"]["status"]>>;

test.beforeAll(async () => {
  if (stack === null) return;
  test.setTimeout(240_000);
  const library = await writeMusicLibrary(12);
  folder = library.root;
  title = library.album;
  media = await startMediaService(stack, folder);
  await addHouseholdLibrary(stack, folder);
  person = await createPerson(stack, "guest-listener-host", "admin");
  host = await signInClient(stack, person);
  policy = await host.core.guests.status();
  await setGuestAddress(stack, `http://localhost:${stack.musicPort}`);
  await host.core.guests.configure({ enabled: true });
  const albums = await host.music.albums.list({ paginationOpts: { numItems: 100, cursor: null } });
  const found = albums.page.find((row) => row.title === title);

  if (found === undefined) throw new Error("Fixture album missing");
  album = found;
  songs = (
    await host.music.albums.tracks({
      albumId: album.id,
      paginationOpts: { numItems: 100, cursor: null },
    })
  ).page;
});

test.afterAll(async () => {
  if (stack === null) return;
  await setGuestAddress(stack, policy.address);
  await host.core.guests.configure({ enabled: policy.enabled });
  await host.dispose();
  // The folder stays: its library does, and a folder made later can get a deleted folder's
  // identity, which the core then refuses as another library's.
  await media?.stop();
});

type Item = Parameters<PlatformSdk["music"]["playback"]["get"]>[0]["item"];

const linkFor = (ref: Item) =>
  host.core.guests.links.create({ target: { kind: "item", item: { domain: "music", ref } } });

const openGuest = async (page: Page, url: string): Promise<void> => {
  await watchMedia(page);
  await page.goto(url).catch(() => {
    throw new Error("Guest navigation failed");
  });
  await expect(page.getByRole("heading", { name: "Open as a guest" })).toBeVisible();
  expect(new URL(page.url()).hash).toBe("");
  await page.getByLabel("Display name").fill("Visitor");
  await page.getByRole("button", { name: "Open", exact: true }).click();
  await expect(page).toHaveURL(/\/music\/guest$/u);
};

/** The album header's Play, which starts the shared songs from the first. */
const play = async (page: Page): Promise<void> => {
  await page.getByRole("main").getByRole("button", { name: "Play", exact: true }).click();
  await expect.poll(() => audioSeconds(page)).toBeGreaterThan(0.5);
};

/** The rows of the album page's song list, by the button that plays each. */
const songRows = (page: Page) => page.getByRole("main").getByRole("button", { name: /^Play ./u });

const noHouseholdControls = async (page: Page): Promise<void> => {
  await expect(page.getByRole("link")).toHaveCount(0);
  await Promise.all(
    [
      "Home",
      "Search",
      "Library",
      "Like",
      "Add to playlist",
      "Devices",
      "Connect",
      "Cast",
      "Start a Jam",
      "Settings",
      "Download",
      "Back",
      "Add to a new playlist",
    ].map((name) => expect(page.getByRole("button", { name, exact: true })).toHaveCount(0)),
  );
  await expect(page.getByRole("button", { name: /^More actions for /u })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^(Like|Unlike) /u })).toHaveCount(0);
};

test("an album link plays two songs in order with only its permitted queue", async ({ page }) => {
  const errors: Array<string> = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const link = await linkFor({ type: "album", id: album.id });
  await openGuest(page, link.url);
  await expect(page.getByRole("heading", { name: title, level: 1 })).toBeVisible();
  await expect(page.getByText(/^Shared by .+ · Ends /u).filter({ visible: true })).toHaveCount(1);
  await expect(songRows(page)).toHaveCount(2);
  await noHouseholdControls(page);
  await play(page);
  const player = page.getByRole("region", { name: "Player" });
  await expect(player).toContainText(FIRST_SONG);
  await expect(player).toContainText(SECOND_SONG, { timeout: 30_000 });
  await expect.poll(() => audioSeconds(page)).toBeGreaterThan(0.5);
  await expect(page.getByRole("button", { name: "Next", exact: true })).toBeDisabled();
  await page.getByRole("button", { name: "Pause", exact: true }).click();
  await expect.poll(() => audioSeconds(page)).toBe(0);
  await page.getByRole("slider", { name: "Seek", exact: true }).press("Home");
  await page.getByRole("slider", { name: "Seek", exact: true }).press("ArrowRight");
  await expect(page.getByRole("slider", { name: "Seek", exact: true })).toHaveAttribute(
    "aria-valuenow",
    "1000",
  );
  await page.getByRole("button", { name: "Previous", exact: true }).click();
  await expect(player).toContainText(FIRST_SONG);
  expect(errors).toEqual([]);
});

test("Enter plays a shared album, and the household's keys do nothing for a guest", async ({
  page,
}) => {
  const errors: Array<string> = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const link = await linkFor({ type: "album", id: album.id });
  await openGuest(page, link.url);
  await expect(page.getByRole("heading", { name: title, level: 1 })).toBeVisible();
  await page.keyboard.press("Enter");
  await expect.poll(() => audioSeconds(page)).toBeGreaterThan(0.5);
  await expect(page.getByRole("region", { name: "Player" })).toContainText(FIRST_SONG);
  // Now Playing, the queue, lyrics, the "…" menu, Go to, shuffle, Play on, and Search.
  await page.keyboard.type("fql.ghsd/");
  await page.keyboard.press("Shift+L");
  await expect(page).toHaveURL(/\/music\/guest$/u);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect.poll(() => audioSeconds(page)).toBeGreaterThan(0.5);
  expect(errors).toEqual([]);
});

test("a song link shows its album with one song, and every household route returns to its share", async ({
  page,
}) => {
  const song = songs[0];

  if (song === undefined) throw new Error("Fixture song missing");
  const link = await linkFor({ type: "track", id: song.id });
  await openGuest(page, link.url);
  await expect(page.getByRole("heading", { name: title, level: 1 })).toBeVisible();
  await expect(songRows(page)).toHaveCount(1);
  await expect(songRows(page)).toHaveAccessibleName(`Play ${song.title}`);
  await expect(page.getByRole("button", { name: "Next", exact: true })).toBeDisabled();
  await play(page);
  await [
    "/music/",
    "/music/search",
    `/music/albums/${album.id}`,
    "/music/settings",
    "/music/likes",
    "/music/playlists",
  ].reduce(async (previous, path) => {
    await previous;
    await page.goto(path);
    await expect(page).toHaveURL(/\/music\/guest$/u);
    await expect(page.getByRole("heading", { name: title, level: 1 })).toBeVisible();
  }, Promise.resolve());
  await expect(page.getByRole("button", { name: `Play ${SECOND_SONG}`, exact: true })).toHaveCount(
    0,
  );
  await noHouseholdControls(page);
});

test("a household member opening the share route goes to music home", async ({ page }) => {
  await signIn(page, person);
  await page.goto("/music/guest");
  await expect(page).toHaveURL(/\/music\/?$/u);
  await expect(page.getByRole("navigation").first()).toBeVisible();
});

for (const reason of ["revoked", "turned off", "maker stopped"] as const) {
  test(`playback stops when the link is ${reason}`, async ({ page }) => {
    const maker =
      reason === "maker stopped" && stack !== null
        ? await signInClient(stack, await createPerson(stack, "stopped-music-host", "member"))
        : host;

    try {
      if (maker !== host) {
        const me = await maker.core.auth.sessions.current();
        await host.core.guests.allow({ userId: me.userId, allowed: true });
      }

      const link = await maker.core.guests.links.create({
        target: { kind: "item", item: { domain: "music", ref: { type: "album", id: album.id } } },
      });

      await openGuest(page, link.url);
      await play(page);

      if (reason === "revoked") await host.core.guests.links.revoke({ linkId: link.linkId });
      else if (reason === "turned off") await host.core.guests.configure({ enabled: false });
      else {
        const me = await maker.core.auth.sessions.current();

        await host.core.guests.allow({ userId: me.userId, allowed: false });
      }

      await expect(page.getByRole("heading", { name: "This link isn't available" })).toBeVisible();
      await expect.poll(() => audioSeconds(page)).toBe(0);
      await expect(page.getByRole("region", { name: "Player" })).toHaveCount(0);
    } finally {
      if (reason === "turned off") await host.core.guests.configure({ enabled: true });

      if (maker !== host) await maker.dispose();
    }
  });
}

test("the server ends buffered audio at link expiry despite a fast browser clock", async ({
  page,
}) => {
  if (stack === null) return;
  const link = await linkFor({ type: "album", id: album.id });

  const response = await fetch(`${stack.platformUrl}/api/mutation`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Convex ${stack.adminKey}` },
    body: JSON.stringify({
      path: "_system/frontend/patchDocumentsFields",
      args: { table: "shareLinks", ids: [link.linkId], fields: { expiresAt: Date.now() + 15_000 } },
      format: "json",
    }),
  });

  expect(response.ok).toBe(true);
  expect(await response.text()).toMatch(/^\{\s*"status"\s*:\s*"success"/u);
  await openGuest(page, link.url);
  await page.clock.setFixedTime(new Date(Date.now() + 3 * 24 * 60 * 60 * 1000));
  await play(page);
  await expect(page.getByRole("heading", { name: "This link isn't available" })).toBeVisible({
    timeout: 30_000,
  });
  await expect.poll(() => audioSeconds(page)).toBe(0);
});

const SyncModification = Schema.StructWithRest(
  Schema.Struct({
    type: Schema.String,
    queryId: Schema.optionalKey(Schema.Int),
    udfPath: Schema.optionalKey(Schema.String),
  }),
  [Schema.Record(Schema.String, Schema.Json)],
);

const parseSyncMessage = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.StructWithRest(
      Schema.Struct({
        type: Schema.String,
        modifications: Schema.optionalKey(Schema.Array(SyncModification)),
      }),
      [Schema.Record(Schema.String, Schema.Json)],
    ),
  ),
);

/** Refuses one real subscription to the query at `udfPath`, then lets its retry reach the core. */
const refuseQueryOnce = async (
  page: Page,
  udfPath: string,
  code: "unauthenticated" | "internal",
): Promise<() => number> => {
  const failureMessage = code === "unauthenticated" ? "Session renewing" : "Query unavailable";
  let refusals = 0;
  await page.routeWebSocket("**/sync", (socket) => {
    const upstream = socket.connectToServer();
    const identities = new Set<number>();
    socket.onMessage((message) => {
      const data = parseSyncMessage(String(message));

      if (data.modifications !== undefined) {
        for (const modification of data.modifications) {
          if (modification["udfPath"] === udfPath && modification.queryId !== undefined)
            identities.add(modification["queryId"]);
        }
      }

      upstream.send(message);
    });
    upstream.onMessage((message) => {
      const data = parseSyncMessage(String(message));

      if (refusals > 0 || data.modifications === undefined) {
        socket.send(message);

        return;
      }

      const modifications = data.modifications.map((modification) => {
        if (
          modification["type"] !== "QueryUpdated" ||
          modification.queryId === undefined ||
          !identities.has(modification["queryId"])
        )
          return modification;
        refusals += 1;

        return {
          type: "QueryFailed",
          queryId: modification["queryId"],
          errorMessage: failureMessage,
          errorData: { code, message: failureMessage },
          logLines: [],
          journal: null,
        };
      });

      socket.send(JSON.stringify({ ...data, modifications }));
    });
  });

  return () => refusals;
};

for (const [query, code] of [
  ["music/playback:get", "internal"],
  ["music/playback:get", "unauthenticated"],
  ["music/playback:tracks", "internal"],
] as const) {
  test(`${query} ${code} recovers without treating the link as gone`, async ({ page }) => {
    const refused = await refuseQueryOnce(page, query, code);
    const link = await linkFor({ type: "album", id: album.id });
    await openGuest(page, link.url);

    if (code === "internal") {
      await expect(page.getByRole("heading", { name: "Can't reach the server" })).toBeVisible();
      await page.getByRole("button", { name: "Try again", exact: true }).click();
    }

    await expect(page.getByRole("heading", { name: title, level: 1 })).toBeVisible();
    expect(refused()).toBe(1);
    await play(page);
  });
}

test.describe("a maker's guest links", () => {
  // The dialog copies the one-time address; CI's headless Chromium refuses the clipboard without these.
  test.use({ permissions: ["clipboard-read", "clipboard-write"] });

  test("a maker shares an album from its menu, copies once, and revokes; a member without leave has no entry", async ({
    page,
    browser,
  }) => {
    if (stack === null) return;
    const maker = await createPerson(stack, "guest-maker", "admin");
    const member = await createPerson(stack, "guest-member", "member");
    const platform = await signInClient(stack, maker);
    const guestAddress = "http://guests.example.test";
    const originalPolicy = await platform.core.guests.status();
    const memberContext = await browser.newContext();

    try {
      await setGuestAddress(stack, guestAddress);
      await platform.core.guests.configure({ enabled: true });

      const path = `/music/albums/${album.id}`;
      const memberPage = await memberContext.newPage();
      let policyLoaded = false;
      memberPage.on("websocket", (socket) => {
        socket.on("framereceived", ({ payload }) => {
          if (/"mayShare"\s*:\s*false/u.test(payload.toString())) policyLoaded = true;
        });
      });
      await signIn(memberPage, member);
      await memberPage.goto(path);
      await memberPage.getByRole("button", { name: `More actions for ${title}` }).click();
      await expect.poll(() => policyLoaded).toBe(true);
      await memberPage.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );
      await expect(
        memberPage.getByRole("menuitem", { name: "Guest link", exact: true }),
      ).toHaveCount(0);
      await signIn(page, maker);
      await page.goto(path);
      await page.addStyleTag({
        content: '[data-sensitive="guest-link"] { visibility: hidden !important; }',
      });
      await page.getByRole("button", { name: `More actions for ${title}` }).click();
      await page.getByRole("menuitem", { name: "Guest link", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: `Share ${title}` });
      await dialog.getByRole("button", { name: "Create link", exact: true }).click();

      const addressMatches = await dialog
        .getByLabel("New guest link")
        .evaluate(
          (element, expected) =>
            element instanceof HTMLInputElement && new URL(element.value).origin === expected,
          guestAddress,
        );

      expect(addressMatches).toBe(true);
      await expect(dialog.getByRole("region", { name: "Your guest links" })).toContainText("open");
      await dialog.getByRole("button", { name: "Copy", exact: true }).click();
      await expect(dialog.getByRole("button", { name: "Copied", exact: true })).toBeVisible();
      await dialog.getByRole("button", { name: "Close", exact: true }).click();
      await page.getByRole("button", { name: `More actions for ${title}` }).click();
      await page.getByRole("menuitem", { name: "Guest link", exact: true }).click();
      await expect(dialog.getByLabel("New guest link")).toHaveCount(0);
      await dialog.getByRole("button", { name: "Revoke", exact: true }).click();
      await expect(dialog.getByRole("region", { name: "Your guest links" })).toContainText(
        "revoked",
      );

      const listed = await platform.core.guests.links.list({
        whose: "mine",
        paginationOpts: { numItems: 100, cursor: null },
      });

      expect(
        listed.page.some(
          (row) =>
            row.target?.kind === "item" &&
            row.target.item.ref.id === album.id &&
            row.state === "revoked",
        ),
      ).toBe(true);
    } finally {
      await setGuestAddress(stack, originalPolicy.address);
      await platform.core.guests.configure({ enabled: originalPolicy.enabled });
      await memberContext.close();
      await platform.dispose();
    }
  });

  test("a song's one-time address survives its playlist row disappearing and hides after remote revoke", async ({
    page,
  }) => {
    if (stack === null) return;
    const maker = await createPerson(stack, "song-maker", "admin");
    const platform = await signInClient(stack, maker);
    const originalPolicy = await platform.core.guests.status();

    try {
      await setGuestAddress(stack, "http://guests.example.test");
      await platform.core.guests.configure({ enabled: true });

      const albums = await platform.music.albums.list({
        paginationOpts: { numItems: 100, cursor: null },
      });

      const shared = albums.page.find((row) => row.title === title);

      if (shared === undefined) throw new Error("fixture album missing");

      const tracks = await platform.music.albums.tracks({
        albumId: shared.id,
        paginationOpts: { numItems: 100, cursor: null },
      });

      const track = tracks.page[0];

      if (track === undefined) throw new Error("fixture song missing");

      const { playlistId } = await platform.music.playlists.create({
        name: "Temporary songs",
        trackIds: [track.id],
      });

      await signIn(page, maker);
      await page.goto(`/music/playlists/${playlistId}`);
      await page.addStyleTag({
        content: '[data-sensitive="guest-link"] { visibility: hidden !important; }',
      });
      await page
        .getByRole("button", { name: `More actions for ${track.title}`, exact: true })
        .click();
      await page.getByRole("menuitem", { name: "Guest link", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: `Share ${track.title}` });
      await dialog.getByRole("button", { name: "Create link", exact: true }).click();
      await expect(dialog.getByLabel("New guest link")).toHaveCount(1);

      const items = await platform.music.playlists.items({
        playlistId,
        paginationOpts: { numItems: 100, cursor: null },
      });

      const item = items.page[0];

      if (item === undefined) throw new Error("playlist entry missing");
      await platform.music.playlists.removeItem({ playlistId, itemId: item.itemId });
      await expect(
        page.getByRole("button", { name: `More actions for ${track.title}`, exact: true }),
      ).toHaveCount(0);
      await expect(dialog).toBeVisible();
      await expect(dialog.getByLabel("New guest link")).toHaveCount(1);
      await dialog.getByRole("button", { name: "Copy", exact: true }).click();
      await expect(dialog.getByRole("button", { name: "Copied", exact: true })).toBeVisible();

      const listed = await platform.core.guests.links.list({
        whose: "mine",
        target: { kind: "item", item: { domain: "music", ref: { type: "track", id: track.id } } },
        paginationOpts: { numItems: 25, cursor: null },
      });

      const link = listed.page[0];

      if (link === undefined) throw new Error("created link missing");
      await platform.core.guests.links.revoke({ linkId: link.linkId });
      await expect(dialog.getByLabel("New guest link")).toHaveCount(0);
      await expect(dialog.getByRole("button", { name: "Copied", exact: true })).toHaveCount(0);
      await expect(dialog.getByRole("region", { name: "Your guest links" })).toContainText(
        "revoked",
      );
      await platform.core.guests.configure({ enabled: false });
      await expect(dialog).toHaveCount(0);
      await platform.core.guests.configure({ enabled: true });
      await expect(dialog).toHaveCount(0);
    } finally {
      await setGuestAddress(stack, originalPolicy.address);
      await platform.core.guests.configure({ enabled: originalPolicy.enabled });
      await platform.dispose();
    }
  });
});
