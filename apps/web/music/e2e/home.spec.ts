import { localDay } from "@lar-media/player/home-shelves";
import type { PlatformSdk } from "@lar-media/sdk/promise";
import { expect, test } from "@playwright/test";
import type { Browser, BrowserContextOptions, Page } from "@playwright/test";
import { Schema } from "effect";

import { startMediaService, writeLibraryFolder } from "./media-service";
import type { FixtureSong, MediaService } from "./media-service";
import {
  NO_STACK,
  addManagedLibrary,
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

const run = Date.now().toString(36);

const MINUTE_MS = 60_000;

const HOUR_MS = 60 * MINUTE_MS;

const DAY_MS = 24 * HOUR_MS;

/** Every song's genre, unique to the run, so its mix is this run's alone. */
const GENRE = `Home Tones ${run}`;

const GENRE_MIX = `${GENRE} mix`;

/** Played lately: Back in rotation, On repeat, and Top artists come from it. */
const ROTATION = { album: `Rotation ${run}`, artist: `Spin Band ${run}`, song: "Spin", count: 8 };

/** Played often long ago: Forgotten favorites, for one person. */
const FORGOTTEN = {
  album: `Forgotten ${run}`,
  artist: `Old Flame ${run}`,
  song: "Ember",
  count: 6,
};

/** Never played, and moved back in time: Never played. */
const UNHEARD = { album: `Unheard ${run}`, artist: `Stranger ${run}`, song: "Quiet", count: 3 };

const ALBUMS = [ROTATION, FORGOTTEN, UNHEARD] as const;

/** Short songs, since a play counts after half of one, all of the run's genre and of the 1980s. */
const songsOf = (album: (typeof ALBUMS)[number], frequency: number): ReadonlyArray<FixtureSong> =>
  Array.from({ length: album.count }, (_, index) => ({
    title: `${album.song} ${String(index + 1)}`,
    artist: album.artist,
    albumArtist: album.artist,
    album: album.album,
    track: index + 1,
    seconds: 3,
    frequency: frequency + index * 20,
    genre: GENRE,
    year: 1987,
  }));

/** The desktop Home's shelves for someone who plays all of them, in Home's order. */
const EVERY_SHELF = [
  "On repeat",
  "Top artists",
  "Made for you",
  "Recently added",
  "Forgotten favorites",
  "Never played",
];

const SHELF_NAMES = new Set(["Back in rotation", ...EVERY_SHELF]);

type TrackId = Awaited<ReturnType<PlatformSdk["music"]["tracks"]["get"]>>["id"];

type AlbumId = Awaited<ReturnType<PlatformSdk["music"]["albums"]["list"]>>["page"][number]["id"];

/** The run's songs by title, and its albums by title. */
interface Catalog {
  readonly songs: ReadonlyMap<string, TrackId>;
  readonly albums: ReadonlyMap<string, AlbumId>;
}

let media: MediaService | undefined;

let catalog: Catalog = { songs: new Map(), albums: new Map() };

/** Plays lately and long ago: every shelf. */
let ana: Person | undefined;

/** Plays other songs lately: their own On repeat, and no Forgotten favorites. */
let ben: Person | undefined;

/** Has played nothing. */
let cleo: Person | undefined;

const songId = (title: string): TrackId => {
  const id = catalog.songs.get(title);

  if (id === undefined) throw new Error(`no song ${title}`);

  return id;
};

const titleOf = (id: TrackId): string =>
  [...catalog.songs].find(([, song]) => song === id)?.[0] ?? id;

/** Reads the run's albums and their songs, page by page, once the scan stored them. */
const readCatalog = async (platform: PlatformSdk): Promise<Catalog> => {
  const albums = new Map<string, AlbumId>();

  const page = async (cursor: string | null): Promise<void> => {
    const answer = await platform.music.albums.list({ paginationOpts: { numItems: 100, cursor } });

    for (const album of answer.page) {
      if (ALBUMS.some((wanted) => wanted.album === album.title)) albums.set(album.title, album.id);
    }

    if (!answer.isDone && albums.size < ALBUMS.length) await page(answer.continueCursor);
  };

  await page(null);

  const tracks = await Promise.all(
    [...albums.values()].map((albumId) =>
      platform.music.albums.tracks({ albumId, paginationOpts: { numItems: 100, cursor: null } }),
    ),
  );

  const songs = new Map(
    tracks.flatMap((answer) => answer.page.map((track) => [track.title, track.id] as const)),
  );

  return { songs, albums };
};

/** `count` plays of each song, a minute apart; the first song's latest `agoMs` before `now`. */
const playsOf = (
  titles: ReadonlyArray<string>,
  count: number,
  agoMs: (index: number) => number,
  now: number,
) =>
  titles.flatMap((title, index) =>
    Array.from({ length: count }, (_, n) => ({
      trackId: songId(title),
      playedAt: now - agoMs(index) - n * MINUTE_MS,
    })),
  );

/** Stores `person`'s plays as a device back online sends them: counted, at the times given. */
const played = async (
  person: Person,
  plays: (now: number) => ReadonlyArray<{ readonly trackId: TrackId; readonly playedAt: number }>,
): Promise<void> => {
  if (stack === null) return;

  const platform = await signInClient(stack, person);

  try {
    const sentAt = Date.now();

    const { recorded } = await platform.music.play.reportOffline({
      plays: [...plays(sentAt)],
      sentAt,
    });

    expect(recorded).toBe(plays(sentAt).length);
  } finally {
    await platform.dispose();
  }
};

const DashboardAnswer = Schema.fromJsonString(
  Schema.Struct({ status: Schema.Literals(["success", "error"]) }),
);

/** Moves an album's add time `agoMs` back by hand, as the dashboard does: no scan finds old albums. */
const addedAgo = async (target: StackEnv, albumId: AlbumId, agoMs: number): Promise<void> => {
  const response = await fetch(`${target.platformUrl}/api/mutation`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Convex ${target.adminKey}` },
    body: JSON.stringify({
      path: "_system/frontend/patchDocumentsFields",
      args: { table: "albums", ids: [albumId], fields: { addedAt: Date.now() - agoMs } },
      format: "json",
    }),
  });

  expect(Schema.decodeSync(DashboardAnswer)(await response.text()).status).toBe("success");
};

test.beforeAll(async () => {
  if (stack === null) return;

  const root = await writeLibraryFolder([
    ...songsOf(ROTATION, 300),
    ...songsOf(FORGOTTEN, 500),
    ...songsOf(UNHEARD, 700),
  ]);

  media = await startMediaService(stack, root);

  const { manager } = await addManagedLibrary(stack, root);
  const platform = await signInClient(stack, manager);

  try {
    catalog = await readCatalog(platform);
  } finally {
    await platform.dispose();
  }

  const unheard = catalog.albums.get(UNHEARD.album);

  if (unheard === undefined) throw new Error(`no album ${UNHEARD.album}`);

  await addedAgo(stack, unheard, 30 * DAY_MS);

  const [listener, other, newcomer] = await Promise.all([
    createPerson(stack, "ana", "member"),
    createPerson(stack, "ben", "member"),
    createPerson(stack, "cleo", "member"),
  ]);

  // Ana: four plays each of Spin 1 to 7 in the last hours, Spin 1 latest; seven of Ember 1 and six
  // of Ember 2 four months ago.
  await played(listener, (now) => [
    ...playsOf(
      ["Spin 1", "Spin 2", "Spin 3", "Spin 4", "Spin 5", "Spin 6", "Spin 7"],
      4,
      (index) => (index + 1) * HOUR_MS,
      now,
    ),
    ...playsOf(["Ember 1"], 7, () => 120 * DAY_MS, now),
    ...playsOf(["Ember 2"], 6, () => 121 * DAY_MS, now),
  ]);

  // Ben: four plays each of Ember 3 to 5 in the last hours.
  await played(other, (now) =>
    playsOf(["Ember 3", "Ember 4", "Ember 5"], 4, (index) => (index + 1) * HOUR_MS, now),
  );

  ana = listener;
  ben = other;
  cleo = newcomer;
});

test.afterAll(async () => {
  await media?.stop();
});

/** The names of the Home shelves `page` shows, top to bottom. */
const shelvesOf = (page: Page): Promise<ReadonlyArray<string>> =>
  page
    .getByRole("main")
    .getByRole("region")
    .evaluateAll((regions) =>
      regions.map(
        (region) =>
          document.getElementById(region.getAttribute("aria-labelledby") ?? "")?.textContent ?? "",
      ),
    )
    .then((names) => names.filter((name) => SHELF_NAMES.has(name)));

/** The songs a song shelf's rows play, top to bottom, by their play buttons' names. */
const rowsOf = (page: Page, shelf: string): Promise<ReadonlyArray<string>> =>
  page
    .getByRole("table", { name: shelf })
    .getByRole("row")
    .evaluateAll((rows) =>
      rows.map(
        (row) =>
          row.querySelector('button[aria-label^="Play "]')?.getAttribute("aria-label")?.slice(5) ??
          "",
      ),
    );

/** Opens Home in a browser of its own, signed in as `person`. */
const homeOf = async (
  browser: Browser,
  baseURL: string | undefined,
  person: Person,
  narrow = false,
) => {
  const options: BrowserContextOptions = narrow ? { viewport: { width: 393, height: 852 } } : {};

  if (baseURL !== undefined) options.baseURL = baseURL;

  const context = await browser.newContext(options);
  const page = await context.newPage();

  await signIn(page, person);
  await page.goto("/music/");
  await expect(
    page.getByRole("heading", {
      level: 1,
      name: new RegExp(person.username, "u"),
    }),
  ).toBeVisible();

  return { page, close: () => context.close() };
};

/** The queue's songs in play order, without autoplay's, and the index of the one playing. */
const queueOf = async (platform: PlatformSdk) => {
  const [state, list] = await Promise.all([
    platform.music.queue.get({}),
    platform.music.queue.list({ paginationOpts: { numItems: 100, cursor: null } }),
  ]);

  const entries = list.page.filter((entry) => !entry.autoplay);

  return {
    trackIds: entries.map((entry) => entry.track.id),
    playing: entries.findIndex((entry) => entry.itemId === state.current),
    shuffle: state.shuffle,
  };
};

test("Home shows a person's shelves in order: their songs, artists, mixes, and albums", async ({
  page,
}) => {
  if (stack === null || ana === undefined) return;

  await signIn(page, ana);
  await page.goto("/music/");

  await expect.poll(() => shelvesOf(page)).toEqual(EVERY_SHELF);

  // A song shelf shows its first five songs, each row with the menu every song row has.
  await expect
    .poll(() => rowsOf(page, "On repeat"))
    .toEqual(["Spin 1", "Spin 2", "Spin 3", "Spin 4", "Spin 5"]);
  await expect(
    page
      .getByRole("table", { name: "On repeat" })
      .getByRole("button", { name: "More actions for Spin 3" }),
  ).toBeAttached();
  await expect.poll(() => rowsOf(page, "Forgotten favorites")).toEqual(["Ember 1", "Ember 2"]);

  const main = page.getByRole("main");

  // Let the browser handle horizontal history swipes while keeping vertical scroll inside Home.
  await expect(main).toHaveCSS("overscroll-behavior-x", "auto");
  await expect(main).toHaveCSS("overscroll-behavior-y", "contain");

  await expect(
    main.getByRole("region", { name: "Top artists" }).getByRole("link", { name: ROTATION.artist }),
  ).toBeVisible();
  await expect(
    main
      .getByRole("region", { name: "Made for you" })
      .getByRole("button", { name: `Play ${GENRE_MIX}` }),
  ).toBeVisible();
  await expect(
    main.getByRole("region", { name: "Never played" }).getByRole("link", { name: UNHEARD.album }),
  ).toBeVisible();
});

test("right-clicking a song acts on that song on Home, Liked songs and Songs", async ({ page }) => {
  if (stack === null || ana === undefined) return;

  await signIn(page, ana);
  await page.goto("/music/");

  const repeat = page.getByRole("table", { name: "On repeat" });

  await repeat.getByRole("row", { name: /Spin 3/u }).click({ button: "right" });
  await page.getByRole("menuitem", { name: /^Like\b/u }).click();
  await expect(page).toHaveURL(/\/music\/$/u);
  await page.getByRole("link", { name: "Liked songs", exact: true }).click();

  const liked = page.getByRole("table", { name: "Liked songs" });

  await liked.getByRole("row", { name: /Spin 3/u }).click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: /^Unlike\b/u })).toBeVisible();
  await page.keyboard.press("Shift+l");
  await expect(page.getByRole("menu")).toBeHidden();
  await expect(page.getByText("Songs you like show up here.", { exact: false })).toBeVisible();

  await page.getByRole("link", { name: "Songs", exact: true }).click();
  await page
    .getByRole("row", { name: new RegExp(`Spin 2.*${ROTATION.album}`, "u") })
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "File info" }).click();
  await expect(page.getByRole("dialog", { name: "File info" })).toContainText("Spin 2");
});

test("collection menus open in place and create a playlist with the selected album", async ({
  page,
}) => {
  if (stack === null || ana === undefined) return;

  await signIn(page, ana);
  await page.goto("/music/");

  const artist = page
    .getByRole("region", { name: "Top artists" })
    .getByRole("link", { name: ROTATION.artist });

  await artist.click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Play next" })).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toBeHidden();
  await expect(page.locator("body")).toBeFocused();
  await expect(page).toHaveURL(/\/music\/$/u);

  const tile = page
    .getByRole("main")
    .getByRole("link", { name: ROTATION.album, exact: true })
    .first();

  await tile.press("Shift+F10");
  await expect(page.getByRole("menu")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(tile).toBeFocused();

  await page.getByRole("link", { name: "Albums", exact: true }).click();
  // Home, which links to the album too, stays on screen until the Albums page is ready.
  await expect(page.getByRole("heading", { name: "Albums", level: 1 })).toBeVisible();
  const album = page.getByRole("link", { name: ROTATION.album }).first();

  await album.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Add to playlist" }).hover();
  await page.getByRole("menuitem", { name: "New playlist…" }).click();

  const dialog = page.getByRole("dialog", { name: "New playlist" });
  const name = `My rotation ${run}`;

  await expect(dialog.getByText(`These songs · ${String(ROTATION.count)}`)).toBeVisible();
  await dialog.getByLabel("Name").fill(name);
  await dialog.getByRole("button", { name: "Create" }).click();
  await expect(page.getByRole("heading", { name })).toBeVisible();

  const row = page.getByRole("main").getByRole("row", { name: /Spin 3/u });

  await row.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Remove from this playlist" }).click();
  await expect(row).toHaveCount(0);
  await page.getByRole("link", { name }).click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Add to queue" })).toBeEnabled();
  await page.getByRole("menuitem", { name: "Edit details…" }).click();
  await expect(page.getByRole("dialog", { name: "Edit details" }).getByLabel("Name")).toHaveValue(
    name,
  );
});

test("a row of a song shelf plays the whole shelf from its song", async ({ page }) => {
  if (stack === null || ana === undefined) return;

  const platform = await signInClient(stack, ana);

  try {
    const shelf = (await platform.music.library.personal({})).onRepeat.map((song) => song.id);

    expect(shelf).toHaveLength(7);

    await signIn(page, ana);
    await page.goto("/music/");
    await page
      .getByRole("table", { name: "On repeat" })
      .getByRole("row", { name: /Spin 2/u })
      .dblclick();

    await expect(page.getByRole("region", { name: "Player" }).getByText("Spin 2")).toBeVisible();
    await expect
      .poll(async () => {
        const queue = await queueOf(platform);

        return { trackIds: queue.trackIds, playing: queue.playing };
      })
      .toEqual({ trackIds: shelf, playing: 1 });
  } finally {
    await platform.dispose();
  }
});

test("a mix plays today's songs in the order the mix gives them, with shuffle off", async ({
  page,
}) => {
  if (stack === null || ana === undefined) return;

  const platform = await signInClient(stack, ana);

  try {
    const mix = (await platform.music.library.personal({})).mixes.find(
      (offered) => offered.title === GENRE_MIX,
    );

    if (mix === undefined) throw new Error(`no ${GENRE_MIX}`);

    const { trackIds } = await platform.music.library.mix({
      kind: mix.kind,
      key: mix.key,
      day: localDay(Date.now()),
    });

    const [first = songId("Spin 1")] = trackIds;

    // Shuffle on beforehand, which playing the mix turns off.
    await platform.music.queue.shuffle({ on: true });

    await signIn(page, ana);
    await page.goto("/music/");
    await page
      .getByRole("region", { name: "Made for you" })
      .getByRole("button", { name: `Play ${GENRE_MIX}` })
      .click();

    await expect(
      page.getByRole("region", { name: "Player" }).getByText(titleOf(first), { exact: true }),
    ).toBeVisible();
    await expect
      .poll(() => queueOf(platform))
      .toEqual({ trackIds: [...trackIds], playing: 0, shuffle: false });
    // The click left nothing focused, as every click does.
    await expect
      .poll(() => page.evaluate(() => document.activeElement === document.body))
      .toBe(true);
  } finally {
    await platform.dispose();
  }
});

test("a second person sees shelves of their own plays", async ({ browser, baseURL }) => {
  if (stack === null || ben === undefined) return;

  const { page, close } = await homeOf(browser, baseURL, ben);

  try {
    await expect
      .poll(() => shelvesOf(page))
      .toEqual(["On repeat", "Top artists", "Made for you", "Recently added", "Never played"]);
    await expect.poll(() => rowsOf(page, "On repeat")).toEqual(["Ember 3", "Ember 4", "Ember 5"]);
  } finally {
    await close();
  }
});

test("a person who has played nothing sees what is new and what nobody played", async ({
  browser,
  baseURL,
}) => {
  if (stack === null || cleo === undefined) return;

  const { page, close } = await homeOf(browser, baseURL, cleo);

  try {
    await expect.poll(() => shelvesOf(page)).toEqual(["Recently added", "Never played"]);
    await expect(
      page
        .getByRole("main")
        .getByRole("region", { name: "Never played" })
        .getByRole("link", { name: UNHEARD.album }),
    ).toBeVisible();
  } finally {
    await close();
  }
});

test("a narrow viewport shows the same web Home shelves in the same order", async ({
  browser,
  baseURL,
}) => {
  if (stack === null || ana === undefined) return;

  const { page, close } = await homeOf(browser, baseURL, ana, true);

  try {
    await expect.poll(() => shelvesOf(page)).toEqual(EVERY_SHELF);
    await expect.poll(() => rowsOf(page, "On repeat")).toHaveLength(5);
  } finally {
    await close();
  }
});

const Modification = Schema.StructWithRest(
  Schema.Struct({
    type: Schema.String,
    queryId: Schema.optionalKey(Schema.Int),
    udfPath: Schema.optionalKey(Schema.String),
  }),
  [Schema.Record(Schema.String, Schema.Json)],
);

const parseFrame = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.StructWithRest(
      Schema.Struct({
        type: Schema.String,
        modifications: Schema.optionalKey(Schema.Array(Modification)),
      }),
      [Schema.Record(Schema.String, Schema.Json)],
    ),
  ),
);

/** Fails every answer to the query at `udfPath` on `page`'s sync socket, as a refusing core does. */
const failQuery = async (page: Page, udfPath: string): Promise<void> => {
  await page.routeWebSocket("**/sync", (socket) => {
    const upstream = socket.connectToServer();
    const failing = new Set<number>();

    socket.onMessage((message) => {
      for (const modification of parseFrame(String(message)).modifications ?? []) {
        if (modification.udfPath === udfPath && modification.queryId !== undefined) {
          failing.add(modification.queryId);
        }
      }

      upstream.send(message);
    });

    upstream.onMessage((message) => {
      const frame = parseFrame(String(message));

      if (frame.modifications === undefined) {
        socket.send(message);

        return;
      }

      const modifications = frame.modifications.map((modification) =>
        modification.type === "QueryUpdated" &&
        modification.queryId !== undefined &&
        failing.has(modification.queryId)
          ? {
              type: "QueryFailed",
              queryId: modification.queryId,
              errorMessage: "Query unavailable",
              errorData: { code: "internal", message: "Query unavailable" },
              logLines: [],
              journal: null,
            }
          : modification,
      );

      socket.send(JSON.stringify({ ...frame, modifications }));
    });
  });
};

test("Home opens with the shelves its own answer gives when the personal shelves fail", async ({
  page,
}) => {
  if (stack === null || ana === undefined) return;

  await failQuery(page, "music/library:personal");
  await signIn(page, ana);
  await page.goto("/music/");

  await expect(
    page.getByRole("heading", { level: 1, name: new RegExp(ana.username, "u") }),
  ).toBeVisible();
  await expect.poll(() => shelvesOf(page)).toEqual(["Recently added"]);
  // Back in rotation shows the albums played last as the quick tiles.
  await expect(
    page.getByRole("main").getByRole("link", { name: ROTATION.album }).first(),
  ).toBeVisible();
});

test("a song shelf leaves out the file format that a playlist's rows show", async ({ page }) => {
  if (stack === null || ana === undefined) return;

  const platform = await signInClient(stack, ana);
  const trackId = songId("Spin 1");

  try {
    // The format cell reads "FLAC 16/48": the codec, then its depth and rate or its bitrate.
    const codec = (await platform.music.tracks.get({ trackId })).codec.toUpperCase();
    const format = new RegExp(`^${codec}( |$)`, "u");

    const { playlistId } = await platform.music.playlists.create({
      name: `Formats ${run}`,
      trackIds: [trackId],
    });

    try {
      await signIn(page, ana);
      await page.goto("/music/");

      const shelf = page.getByRole("table", { name: "On repeat" });

      await expect(shelf.getByRole("row", { name: /Spin 1/u })).toBeVisible();
      await expect(shelf.getByText(format)).toHaveCount(0);
      await expect(
        page.getByRole("table", { name: "Forgotten favorites" }).getByText(format),
      ).toHaveCount(0);

      await page.goto(`/music/playlists/${playlistId}`);
      await expect(page.getByRole("columnheader", { name: "FORMAT" })).toBeVisible();
      await expect(page.getByRole("row", { name: /Spin 1/u }).getByText(format)).toBeVisible();
    } finally {
      await platform.music.playlists.remove({ playlistId });
    }
  } finally {
    await platform.dispose();
  }
});
