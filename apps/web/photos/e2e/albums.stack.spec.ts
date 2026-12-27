import type { PlatformSdk } from "@lar-media/sdk/promise";
import { devices, expect, test } from "@playwright/test";
import type { Browser, Locator, Page, WebSocketRoute } from "@playwright/test";

import { failQuery } from "./failing-query";
import { fingerOn } from "./finger";
import { inTurn, photos } from "./harness";
import { holdSocket } from "./held-socket";
import { fillVault, openPhotoServer, seedVault, userIdOf } from "./household";
import type { PhotoServer } from "./household";
import { buildMediaService } from "./media-service";
import { createPerson, ensureOwner, signIn, signInClient } from "./people";
import type { Person } from "./people";
import { photoToolsAvailable } from "./photo-files";
import { allDrawn, isOpen, openPhotos, reloadOpen, said, viewer } from "./photo-screens";
import { stackEnv } from "./stack-env";
import { stillClock } from "./still-clock";

const stack = stackEnv();

const hasTools = await photoToolsAvailable();

test.skip(stack === null, "needs the dev stack: scripts/dev-stack.sh up");

test.skip(!hasTools, "needs ffmpeg, exiftool, and heif-dec");

// The tests share one media server, which has the stack's one port for it.
test.describe.configure({ mode: "default" });

/** Ann's photos, newest first: enough months for the timeline to scroll. */
const ANNS = [
  "IMG_20240718_120000.jpg",
  "IMG_20240610_120000.jpg",
  "IMG_20240504_120000.jpg",
  "IMG_20240312_120000.jpg",
];

/** Ben's one photo, taken between two of Ann's. */
const BENS = ["IMG_20240520_120000.jpg"];

type AlbumId = Awaited<ReturnType<PlatformSdk["photos"]["albums"]["create"]>>["albumId"];

type PhotoId = Awaited<ReturnType<PlatformSdk["photos"]["timeline"]["page"]>>["page"][number]["id"];

/** Someone with a vault, and their other device. */
interface Owner {
  readonly person: Person;
  readonly device: PlatformSdk;
  /** Their photos, newest first. */
  readonly ids: ReadonlyArray<PhotoId>;
}

let server: PhotoServer | null = null;

let two: { readonly ann: Owner; readonly ben: Owner } | null = null;

const home = (): PhotoServer => {
  if (server === null) throw new Error("The media server is not up");

  return server;
};

const people = (): { readonly ann: Owner; readonly ben: Owner } => {
  if (two === null) throw new Error("Ann and Ben are not set up");

  return two;
};

const idsOf = async (device: PlatformSdk): Promise<ReadonlyArray<PhotoId>> => {
  const { page } = await device.photos.timeline.page({
    shelf: "timeline",
    paginationOpts: { numItems: 200, cursor: null },
  });

  return page.map(({ id }) => id);
};

const makeOwner = async (files: ReadonlyArray<string>): Promise<Owner> => {
  const person = await createPerson(home().stack, "member");

  await fillVault(home(), person, files);

  const device = await signInClient(home().stack, person);

  return { person, device, ids: await idsOf(device) };
};

test.beforeAll(async () => {
  test.setTimeout(180_000);

  if (stack === null || !hasTools) return;

  await ensureOwner(stack);
  buildMediaService();
  server = await openPhotoServer(stack);
});

test.afterAll(async () => server?.stop());

// New people for each test, as a person signs in on no more than 20 new browsers an hour.
test.beforeEach(async () => {
  const [ann, ben] = await Promise.all([makeOwner(ANNS), makeOwner(BENS)]);

  two = { ann, ben };
});

/** Deletes someone's own albums, as one shared with everyone is seen by whoever comes next. */
const deleteAlbums = async ({ photos: { albums } }: PlatformSdk): Promise<void> => {
  const { page } = await albums.list({ paginationOpts: { numItems: 50, cursor: null } });

  await Promise.all(
    page
      .filter(({ access }) => access === "owner")
      .map(async ({ id }) => albums.remove({ albumId: id })),
  );
};

test.afterEach(async () => {
  if (two !== null) await deleteAlbums(two.ann.device);

  await two?.ann.device.dispose();
  await two?.ben.device.dispose();
  two = null;
});

/** All the albums someone sees. */
const everyAlbum = async ({ list }: PlatformSdk["photos"]["albums"]) => {
  const { page: first, continueCursor } = await list({
    paginationOpts: { numItems: 50, cursor: null },
  });

  const { page: rest } = await list({
    paginationOpts: { numItems: 50, cursor: continueCursor },
  });

  return [...first, ...rest];
};

/** Makes an album of Ann's from another device. */
const makeAlbum = async (name: string, photoIds: ReadonlyArray<PhotoId>): Promise<AlbumId> => {
  const { albums } = people().ann.device.photos;
  const { albumId } = await albums.create({ name });

  if (photoIds.length > 0) await albums.addPhotos({ albumId, photoIds: [...photoIds] });

  return albumId;
};

const shareWithBen = async (albumId: AlbumId, role: "collaborator" | "viewer"): Promise<void> => {
  const { ann, ben } = people();
  const userId = await userIdOf(home().stack, ben.person);

  await ann.device.photos.albums.share({ albumId, principal: { kind: "user", userId, role } });
};

const unshareWithBen = async (albumId: AlbumId): Promise<void> => {
  const { ann, ben } = people();
  const userId = await userIdOf(home().stack, ben.person);

  await ann.device.photos.albums.unshare({ albumId, principal: { kind: "user", userId } });
};

/** The ids in an album, oldest first, as someone's other device reads them. */
const inAlbum = async (device: PlatformSdk, albumId: AlbumId): Promise<ReadonlyArray<string>> => {
  const { page } = await device.photos.albums.items({
    albumId,
    paginationOpts: { numItems: 200, cursor: null },
  });

  return page.map(({ id }) => id);
};

const oldestFirst = (ids: ReadonlyArray<string>): ReadonlyArray<string> => ids.toReversed();

const shownIds = (page: Page): Promise<ReadonlyArray<string>> =>
  photos(page).evaluateAll((tiles) => tiles.map((tile) => tile.getAttribute("data-tile") ?? ""));

/** Waits until the screen shows just these photos, in this order. */
const shows = (page: Page, ids: ReadonlyArray<string>): Promise<void> =>
  expect.poll(() => shownIds(page)).toEqual(ids);

const openAlbum = async (page: Page, person: Person, albumId: AlbumId): Promise<void> => {
  await signIn(page, person);
  await page.goto(`/photos/albums/${albumId}`);
  await expect.poll(() => allDrawn(page)).toBe(true);
};

/** A page of someone else, in a browser of their own. */
const elsewhere = async (browser: Browser): Promise<Page> => (await browser.newContext()).newPage();

const button = (on: Locator | Page, name: string): Locator =>
  on.getByRole("button", { name, exact: true });

const dialog = (page: Page, name: string): Locator => page.getByRole("dialog", { name });

/** The open album's name and facts, and what its owner can do with it. */
const albumHeader = (page: Page): Locator => page.locator('[data-slot="album-header"]');

const albumLink = (page: Page, name: string): Locator =>
  page.getByRole("list", { name: "Albums" }).getByRole("link", { name });

/** Selects the photos at some places on the screen. */
const pick = async (page: Page, places: ReadonlyArray<number>): Promise<void> => {
  await inTurn(places.length, async (number) => {
    const at = places[number - 1] ?? 0;

    await photos(page).nth(at).hover();
    await page.getByRole("checkbox").nth(at).click();
  });
  await expect(page.getByText(`${places.length} selected`)).toBeAttached();
};

const menuOf = async (page: Page, on: Locator | Page, item: string): Promise<void> => {
  await button(on, "More").click();
  await page.getByRole("menuitem", { name: item }).click();
};

/** The buttons that are cut off by the window, or lie under something else. */
const outOfReach = (on: Locator): Promise<ReadonlyArray<string>> =>
  on.getByRole("button").evaluateAll((buttons) =>
    buttons.flatMap((each) => {
      const { left, right, top, bottom } = each.getBoundingClientRect();
      const there = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
      const inWindow = left >= 0 && right <= document.documentElement.clientWidth;

      return inWindow && each.contains(there) ? [] : [each.getAttribute("aria-label") ?? ""];
    }),
  );

/** What nobody finds on a photo that is only lent to them. */
const OWNERS_ONLY = /Favorite|Archive|Move to trash|Download|Restore/u;

test("makes an album of selected photos, which shows and turns them oldest first", async ({
  page,
}) => {
  const { ann } = people();
  const [newest, second, third] = ann.ids;

  if (newest === undefined || second === undefined || third === undefined) {
    throw new Error("Ann has more photos");
  }

  await openPhotos(page, ann.person, ANNS.length);
  await pick(page, [0, 1, 2]);
  await button(page, "Add to album").click();
  await expect(dialog(page, "Add to album")).toContainText(
    "Everyone in a shared album sees its photos.",
  );
  await button(dialog(page, "Add to album"), "New album").click();
  await dialog(page, "New album").getByLabel("Name").fill("  Trip ");
  await button(dialog(page, "New album"), "Create").click();
  await expect(page.getByText("3 photos added to Trip")).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByText("3 selected")).toHaveCount(0);

  await page.getByRole("link", { name: "Albums" }).click();
  await expect(page).toHaveTitle("Albums · Lar Photos");
  await expect(albumLink(page, "Trip")).toContainText("3 photos");
  await albumLink(page, "Trip").click();
  await expect(page.getByRole("heading", { name: "Trip", level: 1 })).toBeVisible();
  await shows(page, [third, second, newest]);

  // The oldest photo is first, so on goes to a newer one, and the newest is the end.
  await photos(page).first().click();
  await isOpen(page, third);
  await expect(button(viewer(page), "Older photo")).toHaveCount(0);
  await button(viewer(page), "Newer photo").click();
  await isOpen(page, second);
  await page.keyboard.press("ArrowRight");
  await isOpen(page, newest);
  await expect(button(viewer(page), "Newer photo")).toHaveCount(0);
  await page.keyboard.press("ArrowLeft");
  await isOpen(page, second);

  // The address alone opens the same photo in the same album.
  await reloadOpen(page, second);
  await page.keyboard.press("ArrowRight");
  await isOpen(page, newest);
  await page.keyboard.press("Escape");
  await expect(viewer(page)).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Trip", level: 1 })).toBeVisible();
});

test("makes an empty album, and puts the open photo in it", async ({ page }) => {
  const { ann } = people();
  const [newest, second] = ann.ids;

  if (newest === undefined || second === undefined) throw new Error("Ann has more photos");

  await signIn(page, ann.person);
  await page.goto("/photos/albums");
  await expect(page.getByRole("heading", { name: "No albums yet" })).toBeVisible();
  await button(page, "New album").click();
  // A name of spaces is none.
  await dialog(page, "New album").getByLabel("Name").fill("  ");
  await expect(button(dialog(page, "New album"), "Create")).toBeDisabled();
  await dialog(page, "New album").getByLabel("Name").fill("Trip");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "No photos in it yet" })).toBeVisible();
  await expect(page).toHaveURL(/\/photos\/albums\/[a-z0-9]+$/u);

  const albumUrl = page.url();

  await page.getByRole("link", { name: "Pick photos" }).click();
  await photos(page).first().click();
  await isOpen(page, newest);
  await menuOf(page, viewer(page), "Add to album");

  // The dialog over the photo has the keys: the photo doesn't turn, and Escape closes only it.
  await expect(dialog(page, "Add to album")).toBeVisible();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Escape");
  await expect(dialog(page, "Add to album")).toHaveCount(0);
  await isOpen(page, newest);

  // Left while naming a new album, it starts with the albums again.
  await menuOf(page, viewer(page), "Add to album");
  await button(dialog(page, "Add to album"), "New album").click();
  await expect(dialog(page, "New album")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: /album/u })).toHaveCount(0);
  await menuOf(page, viewer(page), "Add to album");
  await expect(dialog(page, "Add to album")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog(page, "Add to album")).toHaveCount(0);

  // So has a menu, also over the details, which Escape closes next.
  const details = page.getByRole("complementary", { name: "Details" });

  await page.keyboard.press("i");
  await expect(details).toBeVisible();
  await button(viewer(page), "More").click();
  await expect(page.getByRole("menu")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(details).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(details).toHaveCount(0);
  await isOpen(page, newest);

  await menuOf(page, viewer(page), "Add to album");
  await dialog(page, "Add to album").getByRole("button", { name: "Trip" }).click();
  await expect(page.getByText("Photo added to Trip")).toBeVisible();
  await page.keyboard.press("Control+z");
  await expect(page.getByText("Photo added to Trip")).toHaveCount(0);

  // Another one in its place, and then the same again, which is there already.
  await page.keyboard.press("ArrowRight");
  await isOpen(page, second);
  await menuOf(page, viewer(page), "Add to album");
  await dialog(page, "Add to album").getByRole("button", { name: "Trip" }).click();
  await expect(page.getByText("Photo added to Trip")).toBeVisible();
  await menuOf(page, viewer(page), "Add to album");
  await dialog(page, "Add to album").getByRole("button", { name: "Trip" }).click();
  await expect(page.getByText("Photo already in Trip")).toBeVisible();
  await page.goto(albumUrl);
  await shows(page, [second]);
});

test("renames an album, and deletes one after asking, without its photos", async ({ page }) => {
  const { ann } = people();
  const albumId = await makeAlbum("Trip", ann.ids);

  await openAlbum(page, ann.person, albumId);
  await menuOf(page, page, "Rename");

  const name = dialog(page, "Rename album").getByLabel("Name");

  await expect(name).toHaveValue("Trip");
  await name.fill("Norway");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "Norway", level: 1 })).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  await menuOf(page, page, "Delete album");
  await expect(dialog(page, "Delete Norway?")).toContainText("The photos stay where they are.");
  await button(dialog(page, "Delete Norway?"), "Cancel").click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await shows(page, oldestFirst(ann.ids));

  await menuOf(page, page, "Delete album");
  await button(dialog(page, "Delete Norway?"), "Delete").click();
  await expect(page.getByText("Norway deleted")).toBeVisible();
  await expect(page).toHaveURL("/photos/albums");
  await expect(page.getByRole("heading", { name: "No albums yet" })).toBeVisible();
  expect(await idsOf(ann.device)).toEqual(ann.ids);
});

test("shares an album with someone, who sees it and can change nothing", async ({
  page,
  browser,
}) => {
  const { ann, ben } = people();
  const albumId = await makeAlbum("Trip", ann.ids);

  await openAlbum(page, ann.person, albumId);
  await button(page, "Share").click();

  const share = dialog(page, "Share Trip");

  await expect(share).toContainText(
    "Everyone in the album sees its photos, and those added later.",
  );
  await button(share, "Add someone").click();
  await page.getByRole("menuitem", { name: ben.person.username, exact: true }).click();
  await expect(button(share, `${ben.person.username}: Can view`)).toBeVisible();
  // The menu still shows its people while it fades out, and Escape would close the dialog then.
  await expect(page.getByRole("menu")).toHaveCount(0);
  await button(share, "Add someone").click();
  // Everyone else is there, and Ben is in the album already.
  await expect(page.getByRole("menuitem").first()).toBeVisible();
  await expect(page.getByRole("menuitem", { name: ben.person.username, exact: true })).toHaveCount(
    0,
  );
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);

  const bens = await elsewhere(browser);

  await signIn(bens, ben.person);
  await bens.goto("/photos/albums");
  await expect(albumLink(bens, "Trip")).toContainText(ann.person.username);
  // Some photos could be hidden from Ben, so no number is told.
  await expect(albumLink(bens, "Trip")).not.toContainText(/\d+ photos/u);
  await albumLink(bens, "Trip").click();
  await shows(bens, oldestFirst(ann.ids));
  await expect.poll(() => allDrawn(bens)).toBe(true);
  await expect(bens.getByRole("checkbox")).toHaveCount(0);
  await expect(bens.getByRole("button", { name: /Share|More/u })).toHaveCount(0);

  const [oldest = "", next = ""] = oldestFirst(ann.ids);

  await photos(bens).first().click();
  await isOpen(bens, oldest);
  await bens.keyboard.press("ArrowRight");
  await isOpen(bens, next);
  // The details come with the server's word on the photo, after which nothing more is offered.
  await bens.keyboard.press("i");
  await expect(bens.getByRole("complementary", { name: "Details" })).toContainText(
    ann.person.username,
  );
  await expect(viewer(bens).getByRole("button", { name: OWNERS_ONLY })).toHaveCount(0);
  await expect(button(viewer(bens), "More")).toHaveCount(0);

  // As a photo of the album at its own address, but not among Ben's own photos.
  await reloadOpen(bens, next);
  await bens.goto("/photos/");
  await shows(bens, ben.ids);
  await bens.context().close();

  await button(share, `${ben.person.username}: Can view`).click();
  await page.getByRole("menuitem", { name: "Remove" }).click();
  await expect(share.getByRole("list", { name: "People" })).toHaveCount(0);
  await expect(ben.device.photos.albums.get({ albumId })).rejects.toThrow();
});

test("shares an album with everyone, and stops", async ({ page }) => {
  const { ann, ben } = people();
  const albumId = await makeAlbum("Trip", ann.ids);
  const socket = await holdSocket(page);

  await openAlbum(page, ann.person, albumId);
  await button(page, "Share").click();

  const share = dialog(page, "Share Trip");
  const everyone = share.getByRole("switch", { name: "Everyone on this server" });

  await expect(button(share, "Stop sharing")).toHaveCount(0);
  // One change at a time: nothing else can be pressed until the server has answered.
  socket.hold("changes");
  await everyone.click();
  await expect.poll(socket.waiting).toBe(1);
  await expect(everyone).toBeDisabled();
  await expect(button(share, "Add someone")).toBeDisabled();
  socket.release();
  await expect(everyone).toBeChecked();
  await expect(albumHeader(page)).toContainText("4 photos · Everyone");
  expect((await ben.device.photos.albums.get({ albumId })).access).toBe("viewer");
  await shareWithBen(albumId, "collaborator");
  await expect(button(share, `${ben.person.username}: Can edit`)).toBeVisible();

  // Ben has no photos in it, so there is nothing to ask.
  await button(share, "Stop sharing").click();
  await expect(everyone).not.toBeChecked();
  await expect(share.getByRole("list", { name: "People" })).toHaveCount(0);
  await expect(button(share, "Stop sharing")).toHaveCount(0);
  await expect(ben.device.photos.albums.get({ albumId })).rejects.toThrow();
  await button(share, "Done").click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("says that an album is gone once it is no longer shared, or deleted", async ({ page }) => {
  const { ann, ben } = people();
  const albumId = await makeAlbum("Trip", ann.ids);
  const [oldest = ""] = oldestFirst(ann.ids);

  await shareWithBen(albumId, "viewer");
  await openAlbum(page, ben.person, albumId);
  await photos(page).first().click();
  await isOpen(page, oldest);
  await unshareWithBen(albumId);
  await expect(page.getByRole("heading", { name: "This album is gone" })).toBeVisible();
  await expect(viewer(page)).toHaveCount(0);
  await expect(photos(page)).toHaveCount(0);

  // The page under it is whole: the way back works, and so does the album once it is shared again.
  await page.getByRole("main").getByRole("link", { name: "Albums" }).click();
  await expect(page.getByRole("heading", { name: "No albums yet" })).toBeVisible();
  await shareWithBen(albumId, "viewer");
  await albumLink(page, "Trip").click();
  await shows(page, oldestFirst(ann.ids));

  await ann.device.photos.albums.remove({ albumId });
  await expect(page.getByRole("heading", { name: "This album is gone" })).toBeVisible();

  await page.goto("/photos/albums/nothing");
  await expect(page.getByRole("heading", { name: "This album is gone" })).toBeVisible();
});

test("says that the open photo is gone when it is taken out of the album", async ({ page }) => {
  const { ann, ben } = people();
  const albumId = await makeAlbum("Trip", ann.ids);
  const [oldest = "", ...rest] = oldestFirst(ann.ids);
  const taken = ann.ids.at(-1);

  if (taken === undefined) throw new Error("Ann has photos");

  await shareWithBen(albumId, "viewer");
  await openAlbum(page, ben.person, albumId);
  await photos(page).first().click();
  await isOpen(page, oldest);
  await ann.device.photos.albums.removePhotos({ albumId, photoIds: [taken] });
  await expect(page.getByRole("heading", { name: "This photo is gone" })).toBeVisible();
  await expect(said(page)).toContainText("This photo is gone");
  await page.keyboard.press("Escape");
  await expect(viewer(page)).toHaveCount(0);
  await shows(page, rest);
});

test("says that the open photo left the album, to someone who has it in their own place", async ({
  page,
}) => {
  const { ann, ben } = people();
  const albumId = await makeAlbum("Trip", ann.ids);
  const taken = ann.ids.at(-1);

  if (taken === undefined) throw new Error("Ann has photos");

  await shareWithBen(albumId, "collaborator");
  await openAlbum(page, ann.person, albumId);
  await photos(page).first().click();
  await isOpen(page, taken);
  await expect(button(viewer(page), "More")).toBeVisible();
  await ben.device.photos.albums.removePhotos({ albumId, photoIds: [taken] });
  await expect(page.getByRole("heading", { name: "This photo isn't in the album" })).toBeVisible();
  await expect(said(page)).toContainText("This photo isn't in the album");
  await expect(button(viewer(page), "More")).toHaveCount(0);

  // Back in the album, it is there again.
  await ann.device.photos.albums.addPhotos({ albumId, photoIds: [taken] });
  await isOpen(page, taken);
  await expect(button(viewer(page), "More")).toBeVisible();
});

test("asks before someone's photos leave the album with their right to change it", async ({
  page,
}) => {
  const { ann, ben } = people();
  const { username } = ben.person;
  const albumId = await makeAlbum("Trip", ann.ids);
  const anns = oldestFirst(ann.ids);

  const lend = async (): Promise<void> => {
    await shareWithBen(albumId, "collaborator");
    await ben.device.photos.albums.addPhotos({ albumId, photoIds: [...ben.ids] });
  };

  await lend();
  await openAlbum(page, ann.person, albumId);
  await expect(photos(page)).toHaveCount(ANNS.length + BENS.length);
  await button(page, "Share").click();

  const share = dialog(page, "Share Trip");
  const lower = dialog(page, `Make ${username} a viewer?`);

  await button(share, `${username}: Can edit`).click();
  await page.getByRole("menuitemradio", { name: "Can view" }).click();
  await expect(lower).toContainText(
    `${username}'s own photos leave Trip. Only ${username} can put them back.`,
  );
  await button(lower, "Cancel").click();
  await expect(lower).toHaveCount(0);
  await expect(button(share, `${username}: Can edit`)).toBeVisible();
  await expect(photos(page)).toHaveCount(ANNS.length + BENS.length);

  await button(share, `${username}: Can edit`).click();
  await page.getByRole("menuitemradio", { name: "Can view" }).click();
  await button(lower, "Change").click();
  await expect(button(share, `${username}: Can view`)).toBeVisible();
  await shows(page, anns);

  await lend();
  await shows(page, [...anns.slice(0, 2), ...ben.ids, ...anns.slice(2)]);
  await button(share, "Stop sharing").click();
  await expect(dialog(page, "Stop sharing?")).toContainText(`${username}'s own photos leave Trip.`);
  await button(dialog(page, "Stop sharing?"), "Stop sharing").click();
  await expect(share.getByRole("list", { name: "People" })).toHaveCount(0);
  await shows(page, anns);
});

test("asks before it removes someone whose photos leave, also after its dialog was closed", async ({
  page,
}) => {
  const { ann, ben } = people();
  const { username } = ben.person;
  const albumId = await makeAlbum("Trip", ann.ids);
  const socket = await holdSocket(page);
  const share = dialog(page, "Share Trip");
  const question = dialog(page, `Remove ${username}?`);
  const words = `${username}'s own photos leave Trip. Only ${username} can put them back.`;
  const bensRole = async () => (await ben.device.photos.albums.get({ albumId })).access;

  const remove = async (): Promise<void> => {
    await button(share, `${username}: Can edit`).click();
    await page.getByRole("menuitem", { name: "Remove" }).click();
  };

  await shareWithBen(albumId, "collaborator");
  await ben.device.photos.albums.addPhotos({ albumId, photoIds: [...ben.ids] });
  await openAlbum(page, ann.person, albumId);
  await button(page, "Share").click();
  await remove();
  await expect(question).toContainText(words);
  // Escape closes the question and not the dialog under it, also when neither has the focus.
  await expect(button(question, "Remove")).toBeEnabled();
  await question.getByText(words).click();
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  });
  await page.keyboard.press("Escape");
  await expect(question).toHaveCount(0);
  await expect(share).toBeVisible();
  expect(await bensRole()).toBe("collaborator");

  // The server has not yet said whether Ben has photos in it, and Ann is done with the dialog.
  await expect(button(share, `${username}: Can edit`)).toBeEnabled();
  socket.hold("answers");
  await remove();
  await expect.poll(socket.waiting).toBeGreaterThan(0);
  await button(share, "Done").click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  socket.release();
  await expect(question).toContainText(words);
  expect(await bensRole()).toBe("collaborator");
  await button(question, "Remove").click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await shows(page, oldestFirst(ann.ids));
  await expect(ben.device.photos.albums.get({ albumId })).rejects.toThrow();
});

/** Shares Ann's album with Ben, who puts photos of his own in it, and opens it for Ann. */
const openLent = async (page: Page): Promise<AlbumId> => {
  const { ann, ben } = people();
  const albumId = await makeAlbum("Trip", ann.ids);

  await shareWithBen(albumId, "collaborator");
  await ben.device.photos.albums.addPhotos({ albumId, photoIds: [...ben.ids] });
  await openAlbum(page, ann.person, albumId);

  return albumId;
};

/** Has Ann remove Ben from the album, and close the dialog before the page can ask about it. */
const removeAndLeave = async (
  page: Page,
  socket: Awaited<ReturnType<typeof holdSocket>>,
): Promise<Locator> => {
  const { username } = people().ben.person;
  const share = dialog(page, "Share Trip");

  await button(page, "Share").click();
  await expect(button(share, `${username}: Can edit`)).toBeEnabled();
  socket.hold("answers");
  await button(share, `${username}: Can edit`).click();
  await page.getByRole("menuitem", { name: "Remove" }).click();
  await expect.poll(socket.waiting).toBeGreaterThan(0);
  await button(share, "Done").click();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  return dialog(page, `Remove ${username}?`);
};

test("a question that opens by itself takes no key or click meant for something else", async ({
  page,
}) => {
  const { username } = people().ben.person;
  const socket = await holdSocket(page);
  const albumId = await openLent(page);
  const question = await removeAndLeave(page, socket);

  await menuOf(page, page, "Rename");
  await dialog(page, "Rename album").getByLabel("Name").fill("Summer");
  socket.release();
  await expect(question).toBeFocused();
  await expect(question).toHaveAccessibleDescription(
    `${username}'s own photos leave Trip. Only ${username} can put them back.`,
  );
  await expect(button(question, "Remove")).toBeEnabled();
  await page.keyboard.type(" in the north");
  await page.keyboard.press("Enter");
  await expect(question).toBeFocused();

  // A click beside it leaves it open, and a Tab leads back into it.
  await page.mouse.click(5, 5);
  await page.keyboard.press("Tab");
  await expect
    .poll(() => question.evaluate((popup) => popup.contains(document.activeElement)))
    .toBe(true);
  // One that closes says so before it has faded out.
  await expect(question).toHaveAttribute("data-open", "");
  expect((await people().ben.device.photos.albums.get({ albumId })).access).toBe("collaborator");
  await button(question, "Cancel").focus();
  await page.keyboard.press("Enter");
  await expect(question).toHaveCount(0);
  await expect(dialog(page, "Rename album").getByLabel("Name")).toHaveValue("Summer");
});

test("one Escape closes the question that opened by itself, and not the one under it", async ({
  page,
}) => {
  const socket = await holdSocket(page);

  await openLent(page);

  const question = await removeAndLeave(page, socket);

  await menuOf(page, page, "Delete album");
  await expect(dialog(page, "Delete Trip?")).toBeVisible();
  socket.release();
  await expect(button(question, "Remove")).toBeEnabled();
  // Neither has the focus after a click beside them.
  await page.mouse.click(5, 5);
  await page.keyboard.press("Escape");
  await expect(question).toHaveCount(0);
  await expect(dialog(page, "Delete Trip?")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("a second press or a held key says nothing to the next question", async ({ page }) => {
  const { username } = people().ben.person;
  const whileStill = await stillClock(page);
  const socket = await holdSocket(page);
  const albumId = await openLent(page);
  const first = await removeAndLeave(page, socket);
  const share = dialog(page, "Share Trip");
  const next = dialog(page, "Stop sharing?");

  await button(page, "Share").click();
  await button(share, "Stop sharing").click();
  await button(share, "Done").click();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  await whileStill(async ({ pass, until }) => {
    socket.release();
    await until(() => first.isVisible());
    await pass(500);

    const box = await button(first, "Cancel").boundingBox();

    if (box === null) throw new Error("The question has a Cancel button");

    const press = (): Promise<void> =>
      page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);

    await press();
    await until(() => next.isVisible());
    await until(async () => (await first.count()) === 0);
    // Both questions have as many lines, so this is on a button of the next one, whichever.
    await press();
    await button(next, "Stop sharing").click({ force: true });
    await button(next, "Close").click();
    await page.keyboard.press("Enter");
    await page.keyboard.down("Escape");
    await pass(500);
    await page.keyboard.down("Escape");
    await page.keyboard.up("Escape");
    await until(() => button(next, "Stop sharing").isEnabled());
  });
  await expect(next).toBeVisible();
  expect((await people().ben.device.photos.albums.get({ albumId })).access).toBe("collaborator");
  await expect(button(next, "Cancel")).toBeEnabled();
  await button(next, "Cancel").click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await button(page, "Share").click();
  await expect(button(share, `${username}: Can edit`)).toBeVisible();
});

test("a question is gone once the browser is signed in as someone else", async ({ page }) => {
  const { username } = people().ben.person;
  const lines: Array<WebSocketRoute> = [];
  let isOther = false;

  // The core names the session. What it names is another one from when `isOther` is set.
  await page.routeWebSocket("**/sync", (route) => {
    const core = route.connectToServer();

    lines.push(route);
    core.onMessage((message) =>
      route.send(
        isOther
          ? message
              .toString()
              .replaceAll(/"sessionId":"([^"]+)"/gu, (_, id: string) => `"sessionId":"${id}x"`)
          : message,
      ),
    );
  });
  await openLent(page);

  const share = dialog(page, "Share Trip");
  const question = dialog(page, `Remove ${username}?`);

  await button(page, "Share").click();
  await button(share, `${username}: Can edit`).click();
  await page.getByRole("menuitem", { name: "Remove" }).click();
  await expect(question).toBeVisible();
  isOther = true;
  await lines.at(-1)?.close({ code: 1001 });
  await expect(share).toHaveCount(0);
  await expect(photos(page)).toHaveCount(ANNS.length + BENS.length);
  await expect(question).toHaveCount(0);
});

test("asks one question after another, also on another screen", async ({ page }) => {
  const { ann, ben } = people();
  const { username } = ben.person;
  const albumId = await makeAlbum("Trip", ann.ids);
  const socket = await holdSocket(page);
  const share = dialog(page, "Share Trip");
  const lower = dialog(page, `Make ${username} a viewer?`);
  const stop = dialog(page, "Stop sharing?");

  await shareWithBen(albumId, "collaborator");
  await ben.device.photos.albums.addPhotos({ albumId, photoIds: [...ben.ids] });
  await openAlbum(page, ann.person, albumId);
  await button(page, "Share").click();
  await expect(button(share, "Stop sharing")).toBeEnabled();
  socket.hold("answers");
  await button(share, `${username}: Can edit`).click();
  await page.getByRole("menuitemradio", { name: "Can view" }).click();
  await button(share, "Done").click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await button(page, "Share").click();
  await button(share, "Stop sharing").click();
  await button(share, "Done").click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.getByRole("link", { name: "Albums" }).click();
  await expect(page).toHaveURL("/photos/albums");
  socket.release();
  await expect(lower).toBeVisible();
  await expect(stop).toHaveCount(0);
  await button(lower, "Cancel").click();
  await expect(stop).toContainText(`${username}'s own photos leave Trip.`);
  await button(stop, "Stop sharing").click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(albumLink(page, "Trip")).toContainText("4 photos");
  await expect(ben.device.photos.albums.get({ albumId })).rejects.toThrow();
});

/** Names an album in an open dialog, and closes the dialog while the change waits. */
const nameAndLeave = async (
  page: Page,
  socket: Awaited<ReturnType<typeof holdSocket>>,
  [title, name, action]: readonly [string, string, "Create" | "Save"],
): Promise<void> => {
  const naming = dialog(page, title);

  await naming.getByLabel("Name").fill(name);
  socket.hold("changes");
  await button(naming, action).click();
  await expect.poll(socket.waiting).toBe(1);
  await page.keyboard.press("Escape");
  await expect(naming).toHaveCount(0);
};

test("a name that is saved late closes nothing that was opened since", async ({ page }) => {
  const { ann } = people();
  const [newest = ""] = ann.ids;
  const albumId = await makeAlbum("Trip", ann.ids);
  const socket = await holdSocket(page);

  // A new name, and then the dialog that shares the album.
  await openAlbum(page, ann.person, albumId);
  await menuOf(page, page, "Rename");
  await nameAndLeave(page, socket, ["Rename album", "Norway", "Save"]);
  await button(page, "Share").click();
  await expect(dialog(page, "Share Trip")).toBeVisible();
  socket.release();

  const share = dialog(page, "Share Norway");
  const everyone = share.getByRole("switch", { name: "Everyone on this server" });

  await expect(share).toBeVisible();
  // The page hears the answer to this one after the late one.
  await everyone.click();
  await expect(everyone).toBeChecked();
  await button(share, "Done").click();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  // A new album, and then an open photo.
  await page.getByRole("link", { name: "Albums" }).click();
  await button(page, "New album").click();
  await nameAndLeave(page, socket, ["New album", "Empty", "Create"]);
  await page.getByRole("link", { name: "Lar Photos" }).click();
  await photos(page).first().click();
  await isOpen(page, newest);
  socket.release();
  await button(viewer(page), "Favorite").click();
  // The page hears that the heart is on after the late answer.
  await expect(viewer(page).getByRole("button", { name: "Favorite", pressed: true })).toBeVisible();
  await expect
    .poll(async () =>
      (await everyAlbum(ann.device.photos.albums)).map(({ name }) => name).toSorted(),
    )
    .toEqual(["Empty", "Norway"]);
  await isOpen(page, newest);
});

test("a new album that is made late keeps the photos that were picked since", async ({ page }) => {
  const { ann } = people();
  const [newest = "", second = ""] = ann.ids;
  const socket = await holdSocket(page);
  const picker = dialog(page, "Add to album");

  // For the open photo, and then the albums for the next one.
  await openPhotos(page, ann.person, ANNS.length);
  await photos(page).first().click();
  await isOpen(page, newest);
  await menuOf(page, viewer(page), "Add to album");
  await button(picker, "New album").click();
  await nameAndLeave(page, socket, ["New album", "One", "Create"]);
  await page.keyboard.press("ArrowRight");
  await isOpen(page, second);
  await menuOf(page, viewer(page), "Add to album");
  await expect(picker).toBeVisible();
  socket.release();
  await expect(page.getByText("Photo added to One")).toBeVisible();
  await expect(picker).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(picker).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(viewer(page)).toHaveCount(0);

  const [one] = await everyAlbum(ann.device.photos.albums);

  if (one === undefined) throw new Error("Ann made an album");

  expect(await inAlbum(ann.device, one.id)).toEqual([newest]);

  // For a selection, and then one more photo in it.
  await pick(page, [0]);
  await button(page, "Add to album").click();
  await button(picker, "New album").click();
  await nameAndLeave(page, socket, ["New album", "Two", "Create"]);
  await photos(page).nth(1).click();
  await expect(page.getByText("2 selected")).toBeAttached();
  socket.release();
  await expect(page.getByText("Photo added to Two")).toBeVisible();
  await expect(page.getByText("2 selected")).toBeAttached();
});

test("says why a name was not saved, in the dialog or once it is closed", async ({ page }) => {
  const { ann } = people();
  const albumId = await makeAlbum("Trip", ann.ids);
  const socket = await holdSocket(page);
  const rename = dialog(page, "Rename album");

  await openAlbum(page, ann.person, albumId);
  await menuOf(page, page, "Rename");
  await rename.getByLabel("Name").fill("Norway");
  socket.hold("changes");
  await button(rename, "Save").click();
  await expect.poll(socket.waiting).toBe(1);
  socket.refuse("No names today");
  await expect(rename).toContainText("No names today");
  await expect(rename.getByLabel("Name")).toHaveValue("Norway");

  socket.hold("changes");
  await button(rename, "Save").click();
  await expect.poll(socket.waiting).toBe(1);
  await expect(rename).not.toContainText("No names today");
  await page.keyboard.press("Escape");
  await expect(rename).toHaveCount(0);
  socket.refuse("No names today either");
  await expect(page.getByText("No names today either")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Trip", level: 1 })).toBeVisible();
});

test("counts the photos an album shows, and not those in the trash", async ({ page }) => {
  const { ann } = people();
  const albumId = await makeAlbum("Trip", ann.ids);
  const header = albumHeader(page);

  await openAlbum(page, ann.person, albumId);
  await expect(header).toContainText("4 photos");
  await ann.device.photos.assets.trash({ photoIds: [...ann.ids] });
  await expect(page.getByRole("heading", { name: "No photos in it yet" })).toBeVisible();
  await expect(header).toContainText("0 photos");
});

test("says why an album was not deleted", async ({ page }) => {
  const { ann } = people();
  const albumId = await makeAlbum("Trip", ann.ids);
  const socket = await holdSocket(page);

  await openAlbum(page, ann.person, albumId);
  await menuOf(page, page, "Delete album");
  // Another device was first, and this page doesn't know yet.
  socket.hold("answers");
  await ann.device.photos.albums.remove({ albumId });
  await button(dialog(page, "Delete Trip?"), "Delete").click();
  await expect(page).toHaveURL("/photos/albums");
  socket.release();
  await expect(page.getByText("No such photo album")).toBeVisible();
  await expect(page.getByText("Trip deleted")).toHaveCount(0);
});

test("deletes an album without waiting for the albums", async ({ page }) => {
  const { ann } = people();
  const albumId = await makeAlbum("Trip", ann.ids);
  const list = await failQuery(page, "photos/albums:list");

  // By its address, so the page has not asked for the albums yet.
  await openPhotos(page, ann.person, ANNS.length);
  await page.goto(`/photos/albums/${albumId}`);
  await expect(photos(page)).toHaveCount(ANNS.length);
  list.withhold();
  await menuOf(page, page, "Delete album");
  await button(dialog(page, "Delete Trip?"), "Delete").click();
  // The albums are still withheld, so a delete that waited for them would never be sent.
  await expect.poll(async () => (await everyAlbum(ann.device.photos.albums)).length).toBe(0);
});

test("never says that an album is gone to who deletes it", async ({ page }) => {
  const { ann } = people();
  const albumId = await makeAlbum("Trip", ann.ids);
  const whileStill = await stillClock(page);
  const list = await failQuery(page, "photos/albums:list");

  await openAlbum(page, ann.person, albumId);
  list.withhold();
  await menuOf(page, page, "Delete album");

  // The page still shows the album when it hears that there is none, as the albums are not there.
  await whileStill(async ({ until }) => {
    await button(dialog(page, "Delete Trip?"), "Delete").click();
    await until(async () => (await photos(page).count()) === 0);
    await expect(page.getByRole("heading", { name: "This album is gone" })).toHaveCount(0);
    await expect(page.getByLabel("Loading")).toBeAttached();
  });
});

test("goes to the end of an album of several pages with one key", async ({ page }) => {
  const { ann } = people();
  const day = 86_400_000;
  // Older than Ann's own photos, which are then the last, some ten to a month.
  const times = Array.from({ length: 450 }, (_, n) => Date.UTC(2020, 0, 1) + n * 3 * day);

  await seedVault(home().stack, ann.person, times);

  const { page: seeded } = await ann.device.photos.timeline.page({
    shelf: "timeline",
    paginationOpts: { numItems: 200, cursor: null },
  });

  const albumId = await makeAlbum("Trip", []);

  const addFrom = async (cursor: string | null): Promise<void> => {
    const {
      page: some,
      continueCursor,
      isDone,
    } = await ann.device.photos.timeline.page({
      shelf: "timeline",
      paginationOpts: { numItems: 200, cursor },
    });

    await ann.device.photos.albums.addPhotos({ albumId, photoIds: some.map(({ id }) => id) });

    if (!isDone) await addFrom(continueCursor);
  };

  await addFrom(null);
  await signIn(page, ann.person);
  await page.goto(`/photos/albums/${albumId}`);
  await expect(photos(page).first()).toBeVisible();
  await page.getByRole("slider", { name: "Date" }).focus();
  await page.keyboard.press("End");
  await expect(page.locator(`[data-tile="${seeded[0]?.id}"]`)).toBeInViewport();
  await expect(page.getByRole("slider", { name: "Date" })).toHaveAttribute(
    "aria-valuetext",
    "July 2024",
  );
  await expect(albumHeader(page)).toContainText("454 photos");
});

test("takes photos out of an album, and puts them back with Undo", async ({ page }) => {
  const { ann } = people();
  const albumId = await makeAlbum("Trip", ann.ids);
  const all = oldestFirst(ann.ids);
  const [first = "", second = "", third = "", fourth = ""] = all;

  await openAlbum(page, ann.person, albumId);
  await pick(page, [0, 2]);
  await button(page, "Remove from album").click();
  await expect(page.getByText("2 photos removed from Trip")).toBeVisible();
  await shows(page, [second, fourth]);
  await button(page, "Undo").click();
  await shows(page, all);
  expect(await inAlbum(ann.device, albumId)).toEqual(all);

  // The viewer goes on to the photo after it, and Ctrl+Z is for the last change there too.
  await photos(page).nth(1).click();
  await isOpen(page, second);
  await menuOf(page, viewer(page), "Remove from album");
  await isOpen(page, third);
  await expect(page.getByText("Photo removed from Trip")).toBeVisible();
  await expect.poll(() => inAlbum(ann.device, albumId)).toEqual([first, third, fourth]);
  await page.keyboard.press("Control+z");
  await expect.poll(() => inAlbum(ann.device, albumId)).toEqual(all);
  await page.keyboard.press("Escape");
  await expect(viewer(page)).toHaveCount(0);
  await shows(page, all);
  // The photos were never out of Ann's own place for them.
  expect(await idsOf(ann.device)).toEqual(ann.ids);
});

test("leaves an album's name in sight while its photos come and go", async ({ page }) => {
  const { ann } = people();
  const { albums } = ann.device.photos;
  const [newest] = ann.ids;

  if (newest === undefined) throw new Error("Ann has photos");

  const albumId = await makeAlbum("Trip", ann.ids);
  const scrolled = (): Promise<number> => page.evaluate(() => window.scrollY);

  await openAlbum(page, ann.person, albumId);
  await albums.removePhotos({ albumId, photoIds: [newest] });
  await shows(page, oldestFirst(ann.ids.slice(1)));
  expect(await scrolled()).toBe(0);
  await albums.addPhotos({ albumId, photoIds: [newest] });
  await shows(page, oldestFirst(ann.ids));
  expect(await scrolled()).toBe(0);
});

test("someone who may edit adds their own, and is asked before taking out another's", async ({
  page,
}) => {
  const { ann, ben } = people();
  const albumId = await makeAlbum("Trip", ann.ids);
  const [bens = ""] = ben.ids;
  const [first = "", ...others] = oldestFirst(ann.ids);
  // By when each was taken, Ben's photo is the third.
  const together = [first, ...others.slice(0, 1), bens, ...others.slice(1)];

  await shareWithBen(albumId, "collaborator");
  // One Ben may only look at is not among those to add to.
  await shareWithBen(await makeAlbum("Look", []), "viewer");
  await openPhotos(page, ben.person, BENS.length);
  await pick(page, [0]);
  await button(page, "Add to album").click();
  await expect(dialog(page, "Add to album").getByRole("listitem")).toHaveText([
    "New album",
    /^Trip/u,
  ]);
  await dialog(page, "Add to album").getByRole("button", { name: "Trip" }).click();
  await expect(page.getByText("Photo added to Trip")).toBeVisible();

  await page.goto(`/photos/albums/${albumId}`);
  await shows(page, together);
  // Ben changes the photos of the album, which stays Ann's.
  await expect(page.getByRole("button", { name: /Share|More/u })).toHaveCount(0);

  await pick(page, [2]);
  await expect(button(page, "Add to album")).toBeVisible();
  // What is lent is not Ben's to pass on, nor with a photo of his own beside it.
  await photos(page).first().click();
  await expect(page.getByText("2 selected")).toBeAttached();
  await expect(button(page, "Add to album")).toHaveCount(0);
  await photos(page).nth(2).click();
  await expect(page.getByText("1 selected")).toBeAttached();
  await expect(button(page, "Add to album")).toHaveCount(0);
  await button(page, "Remove from album").click();
  await expect(dialog(page, "Remove this photo?")).toContainText("Only they can put it back.");
  await button(dialog(page, "Remove this photo?"), "Cancel").click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(await inAlbum(ben.device, albumId)).toEqual(together);

  await button(page, "Remove from album").click();
  await button(dialog(page, "Remove this photo?"), "Remove").click();
  await expect(page.getByText("Photo removed from Trip")).toBeVisible();
  await expect(button(page, "Undo")).toHaveCount(0);
  await shows(page, together.slice(1));
  await page.keyboard.press("Control+z");
  await expect(
    page.getByText("1 photo stays out. Only the person who added it can put it back"),
  ).toBeVisible();

  // Ben's own photo goes without a question, and comes back.
  await photos(page).nth(1).click();
  await isOpen(page, bens);
  await menuOf(page, viewer(page), "Remove from album");
  await expect(page.getByText("Photo removed from Trip")).toBeVisible();
  await expect.poll(() => inAlbum(ben.device, albumId)).toEqual(others);
  await page.keyboard.press("Control+z");
  await expect.poll(() => inAlbum(ben.device, albumId)).toEqual(together.slice(1));
});

/** Opens Ben's photo in Ann's album, which is the third there, and asks to take it out. */
const askOverPhoto = async (page: Page): Promise<Locator> => {
  await openLent(page);
  await photos(page).nth(2).click();
  await isOpen(page, people().ben.ids[0] ?? "");
  await menuOf(page, viewer(page), "Remove from album");

  const question = dialog(page, "Remove this photo?");

  await expect(question).toBeVisible();

  return question;
};

test("a click beside the question over a photo closes it, and turns no photo", async ({ page }) => {
  const { ann, ben } = people();
  const question = await askOverPhoto(page);

  // The left edge turns to the photo before this one.
  await page.mouse.click(5, 300);
  await expect(question).toHaveCount(0);
  await isOpen(page, ben.ids[0] ?? "");
  // One that had turned meanwhile would go on from there.
  await page.keyboard.press("ArrowRight");
  await isOpen(page, oldestFirst(ann.ids)[2] ?? "");
});

test("a swipe beside the question over a photo turns no photo", async ({ browser }) => {
  const { ann, ben } = people();
  const page = await (await browser.newContext(devices["Pixel 7"])).newPage();
  const question = await askOverPhoto(page);
  const finger = await fingerOn(page);

  await finger.drag([330, 700], [60, 700]);
  await button(question, "Cancel").click();
  await expect(question).toHaveCount(0);
  await isOpen(page, ben.ids[0] ?? "");
  await page.keyboard.press("ArrowRight");
  await isOpen(page, oldestFirst(ann.ids)[2] ?? "");
  await page.context().close();
});

test("takes the changes away from someone who may only look from now on", async ({ page }) => {
  const { ann, ben } = people();
  const albumId = await makeAlbum("Trip", ann.ids);

  await shareWithBen(albumId, "collaborator");
  await openAlbum(page, ben.person, albumId);
  await pick(page, [0, 1]);
  await shareWithBen(albumId, "viewer");
  await expect(page.getByText("2 selected")).toHaveCount(0);
  await expect(page.getByRole("checkbox")).toHaveCount(0);
  await expect(button(page, "Remove from album")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Albums" })).toBeVisible();
});

test("keeps an album's buttons in reach on the narrowest phone", async ({ browser }) => {
  const { ann } = people();
  const albumId = await makeAlbum("A summer in Norway with everyone who was there", ann.ids);

  const context = await browser.newContext({
    ...devices["Pixel 7"],
    viewport: { width: 320, height: 568 },
  });

  const page = await context.newPage();

  await openAlbum(page, ann.person, albumId);

  const header = albumHeader(page);

  await expect(header.getByRole("button")).toHaveCount(2);
  // The date scrubber's handle shows for a moment after every scroll.
  await page.evaluate(() => {
    window.scrollTo(0, 2);
    window.scrollTo(0, 0);
  });
  await expect(page.locator("[data-slot=date-scrubber]")).toHaveAttribute("data-moving", "true");
  expect(await outOfReach(header)).toEqual([]);

  const isTooWide = (): Promise<boolean> =>
    page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );

  expect(await isTooWide()).toBe(false);
  await photos(page).first().tap();
  await isOpen(page, ann.ids.at(-1) ?? "");
  await expect(button(viewer(page), "Archive")).toBeVisible();
  expect(await outOfReach(viewer(page))).toEqual([]);

  // What it says in place of a photo keeps clear of the edges.
  const words = page.getByRole("heading", { name: "This photo isn't in the album" });

  await ann.device.photos.albums.removePhotos({ albumId, photoIds: ann.ids.slice(-1) });
  await expect(words).toBeVisible();

  const { x = 0, width = 0 } = (await words.boundingBox()) ?? {};

  expect(x).toBeGreaterThanOrEqual(16);
  expect(x + width).toBeLessThanOrEqual(320 - 16);
  await page.keyboard.press("Escape");
  await expect(viewer(page)).toHaveCount(0);

  // A name of one long word leaves a dialog's buttons where they are.
  const long = "n".repeat(70);

  await ann.device.photos.albums.rename({ albumId, name: long });
  await expect(page.getByRole("heading", { name: long, level: 1 })).toBeVisible();
  await menuOf(page, page, "Delete album");
  await expect(button(dialog(page, `Delete ${long}?`), "Delete")).toBeVisible();
  await expect.poll(() => outOfReach(dialog(page, `Delete ${long}?`))).toEqual([]);
  await context.close();
});

test("shows the album that changed last first, and more as they are scrolled to", async ({
  page,
}) => {
  const { ann } = people();
  const { albums } = ann.device.photos;
  const socket = await holdSocket(page);

  await inTurn(55, async (number) => {
    await albums.create({ name: `Album ${number}.` });
  });
  await signIn(page, ann.person);
  await page.goto("/photos/albums");

  const links = page.getByRole("list", { name: "Albums" }).getByRole("link");

  await expect(links.first()).toContainText("Album 55.");
  expect(await links.count()).toBeLessThan(55);
  await expect(async () => {
    await links.last().scrollIntoViewIfNeeded();
    expect(await links.count()).toBe(55);
  }).toPass();
  await expect(links.last()).toContainText("Album 1.");

  // Where photos are put in an album, none can be picked until all are there and have their places.
  const later = (await everyAlbum(albums)).at(-1);

  await page.goto("/photos/");
  await expect(photos(page)).toHaveCount(ANNS.length);
  await pick(page, [0]);
  socket.holdFrom(later?.name ?? "");
  await button(page, "Add to album").click();

  const rows = dialog(page, "Add to album").getByRole("listitem");

  await expect.poll(socket.waiting).toBeGreaterThan(0);
  await expect(rows.first()).toHaveText("New album");
  await expect(rows.filter({ hasText: /Album \d/u })).toHaveCount(0);
  socket.release();
  await expect(rows).toHaveCount(56);

  const names = [
    "New album",
    ...Array.from({ length: 55 }, (_, n) => new RegExp(`^Album ${55 - n}\\.`, "u")),
  ];

  await expect(rows).toHaveText(names);

  // The oldest is now the one that changed last, and stays where it is.
  const oldest = (await everyAlbum(albums)).find(({ name }) => name === "Album 1.");
  const [some] = ann.ids;

  if (oldest === undefined || some === undefined) throw new Error("There is an oldest album");

  await albums.addPhotos({ albumId: oldest.id, photoIds: [some] });
  await expect(rows.last()).toContainText("1 photo");
  await expect(rows).toHaveText(names);
  // One that is gone keeps its place too, and can't be picked.
  await albums.remove({ albumId: oldest.id });
  await expect(rows.last().getByRole("button")).toBeDisabled();
  await expect(rows).toHaveText(names);
});
