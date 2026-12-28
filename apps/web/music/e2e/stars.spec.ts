import { expect, test } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";
import { Option, Schema } from "effect";

import { FIRST_SONG, SECOND_SONG, startMediaService, writeMusicLibrary } from "./media-service";
import type { MediaService } from "./media-service";
import { NO_STACK, addHouseholdLibrary, createPerson, reachableStack, signIn } from "./people";

const stack = await reachableStack();

test.skip(stack === null, NO_STACK);

test.describe.configure({ mode: "serial" });

let media: MediaService | undefined;

let album = "";

test.beforeAll(async () => {
  if (stack === null) return;

  // Long songs, so one keeps playing through each test.
  const library = await writeMusicLibrary(120);

  album = library.album;
  media = await startMediaService(stack, library.root);
  await addHouseholdLibrary(stack, library.root);
});

test.afterAll(async () => {
  await media?.stop();
});

const openAlbum = async (page: Page): Promise<void> => {
  await page.goto("/music/albums");
  await page.getByRole("link", { name: album }).first().click();
  await expect(page.getByRole("heading", { name: album })).toBeVisible();
};

const songRow = (page: Page, title: string): Locator =>
  page.getByRole("main").getByRole("row", { name: new RegExp(title, "u") });

const openSongMenu = (page: Page, title: string): Promise<void> =>
  page
    .getByRole("main")
    .getByRole("button", { name: `More actions for ${title}` })
    .click();

const rating = (within: Page | Locator, title: string, said: string): Locator =>
  within.getByRole("group", { name: `Rate ${title}: ${said}`, exact: true });

const nowPlaying = (page: Page): Locator => page.getByRole("dialog", { name: "Now Playing" });

test("the song menu rates by mouse and keyboard, says the rating, and clears it", async ({
  page,
}) => {
  if (stack === null) return;

  await signIn(page, await createPerson(stack, "rater", "member"));
  await openAlbum(page);
  await openSongMenu(page, FIRST_SONG);
  await rating(page, FIRST_SONG, "not rated")
    .getByRole("menuitemradio", { name: "2 stars", exact: true })
    .click();

  // The menu stays open. A double click on a star chooses and clears it, and doesn't reach the
  // row under the menu, which would play the song.
  const fourth = page.getByRole("menuitemradio", { name: /^4 stars/u });

  await expect(rating(page, FIRST_SONG, "2 stars")).toBeVisible();
  await fourth.dblclick({ delay: 100 });
  await expect(rating(page, FIRST_SONG, "not rated")).toBeVisible();
  await fourth.click();
  await expect(rating(page, FIRST_SONG, "4 stars")).toBeVisible();
  await expect(fourth).toHaveAccessibleName("4 stars, your rating. Choose again to clear it");
  await expect(fourth).toHaveAttribute("aria-checked", "true");

  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("Enter");
  await expect(rating(page, FIRST_SONG, "3 stars")).toBeVisible();
  await page.keyboard.press("Escape");

  // The rating is that song's alone, and the server kept it.
  await openSongMenu(page, SECOND_SONG);
  await expect(rating(page, SECOND_SONG, "not rated")).toBeVisible();
  await expect(page.getByRole("region", { name: "Player" })).toBeHidden();
  await page.reload();
  await openSongMenu(page, FIRST_SONG);
  await rating(page, FIRST_SONG, "3 stars").getByRole("menuitemradio", { checked: true }).click();
  await expect(rating(page, FIRST_SONG, "not rated")).toBeVisible();
});

test("Now Playing rates the song, and the player's shortcuts keep working", async ({ page }) => {
  if (stack === null) return;

  await signIn(page, await createPerson(stack, "rater", "member"));
  await openAlbum(page);
  await songRow(page, FIRST_SONG).dblclick();
  await page.getByRole("button", { name: "Open Now Playing" }).click();

  const view = nowPlaying(page);

  await rating(view, FIRST_SONG, "not rated")
    .getByRole("button", { name: "5 stars", exact: true })
    .click();
  await expect(rating(view, FIRST_SONG, "5 stars")).toBeVisible();

  // The clicked star keeps no focus, so Space pauses.
  await page.keyboard.press(" ");
  await expect(view.getByRole("button", { name: "Play", exact: true }).first()).toBeVisible();

  // A focused star leaves Space to the player and takes Enter.
  await view.getByRole("button", { name: "2 stars", exact: true }).focus();
  await page.keyboard.press(" ");
  await expect(view.getByRole("button", { name: "Pause", exact: true }).first()).toBeVisible();
  await expect(rating(view, FIRST_SONG, "5 stars")).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(rating(view, FIRST_SONG, "2 stars")).toBeVisible();

  await page.keyboard.press("]");
  await expect(rating(view, SECOND_SONG, "not rated")).toBeVisible();
});

test("the arrow keys move between the stars of a menu opened from the row", async ({ page }) => {
  if (stack === null) return;

  await signIn(page, await createPerson(stack, "rater", "member"));
  await openAlbum(page);

  const row = songRow(page, FIRST_SONG);
  const star = (name: string) => page.getByRole("menuitemradio", { name, exact: true });

  await row.click({ button: "right" });
  await star("3 stars").click();
  await expect(rating(page, FIRST_SONG, "3 stars")).toBeVisible();
  await page.keyboard.press("ArrowLeft");
  await expect(star("2 stars")).toBeFocused();
  // A menu that closes still takes keys while it fades out, so ask whether it is open.
  await expect(page.getByRole("menu")).toHaveAttribute("data-open");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  await expect(star("4 stars")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(rating(page, FIRST_SONG, "4 stars")).toBeVisible();
});

/** The parts of a mutation the Convex client sends that the test reads. */
const RatingSent = Schema.fromJsonString(
  Schema.Struct({
    type: Schema.Literal("Mutation"),
    udfPath: Schema.Literal("music/stars:set"),
    requestId: Schema.Finite,
  }),
);

const readRating = Schema.decodeUnknownOption(RatingSent);

/**
 * Holds each rating the page sends until `answer` sends it on to the core, or refuses it in the
 * core's place. `holdReads` also holds what the page asks for from then on, until `releaseReads`.
 */
const holdRatings = async (page: Page) => {
  const held: Array<(refuse: boolean) => void> = [];
  const reads: Array<() => void> = [];
  let holding = false;

  await page.routeWebSocket("**/sync", (socket) => {
    const core = socket.connectToServer();

    socket.onMessage((message) => {
      Option.match(readRating(message), {
        onNone: () => {
          if (holding) reads.push(() => core.send(message));
          else core.send(message);
        },
        onSome: ({ requestId }) =>
          held.push((refuse) =>
            refuse
              ? socket.send(
                  JSON.stringify({
                    type: "MutationResponse",
                    requestId,
                    success: false,
                    result: "refused",
                    errorData: { code: "internal", message: "The rating was refused" },
                    logLines: [],
                  }),
                )
              : core.send(message),
          ),
      });
    });
  });

  return {
    answer: async (refuse: boolean): Promise<void> => {
      await expect.poll(() => held.length).toBeGreaterThan(0);
      held.shift()?.(refuse);
    },
    holdReads: () => {
      holding = true;
    },
    releaseReads: () => {
      holding = false;

      for (const send of reads.splice(0)) send();
    },
  };
};

test("a rating shows at once, goes back when refused, and never lands on another song", async ({
  page,
}) => {
  if (stack === null) return;

  await signIn(page, await createPerson(stack, "rater", "member"));

  const { answer } = await holdRatings(page);

  await openAlbum(page);
  await songRow(page, FIRST_SONG).dblclick();
  await page.getByRole("button", { name: "Open Now Playing" }).click();

  const view = nowPlaying(page);
  const star = (name: string) => view.getByRole("button", { name, exact: true });

  await star("3 stars").click();
  await expect(rating(view, FIRST_SONG, "3 stars")).toBeVisible();
  await answer(false);
  await star("1 star").click();
  await expect(rating(view, FIRST_SONG, "1 star")).toBeVisible();
  await answer(true);
  await expect(page.getByText("The rating was refused")).toBeVisible();
  await expect(rating(view, FIRST_SONG, "3 stars")).toBeVisible();

  // Three quick choices, the first refused late: the last one stands.
  await star("5 stars").click();
  await star("2 stars").click();
  await star("4 stars").click();
  await answer(true);
  await expect(rating(view, FIRST_SONG, "4 stars")).toBeVisible();
  await answer(false);
  await answer(false);
  await expect(rating(view, FIRST_SONG, "4 stars")).toBeVisible();

  // The next song shows its own rating while the last one's answer is still on its way.
  await star("1 star").click();
  await page.keyboard.press("]");
  await expect(rating(view, SECOND_SONG, "not rated")).toBeVisible();
  await page.keyboard.press("[");
  await expect(rating(view, FIRST_SONG, "1 star")).toBeVisible();
  await page.keyboard.press("]");
  await star("2 stars").click();
  await answer(true);
  await expect(rating(view, SECOND_SONG, "2 stars")).toBeVisible();
  await answer(false);
  await page.keyboard.press("[");
  await expect(rating(view, FIRST_SONG, "4 stars")).toBeVisible();
  await page.keyboard.press("]");
  await expect(rating(view, SECOND_SONG, "2 stars")).toBeVisible();

  // A choice made in the song's menu is there when the menu opens again, still unanswered.
  await page.keyboard.press("Escape");
  await openSongMenu(page, FIRST_SONG);
  await rating(page, FIRST_SONG, "4 stars")
    .getByRole("menuitemradio", { name: "5 stars", exact: true })
    .click();
  await page.keyboard.press("Escape");
  await openSongMenu(page, FIRST_SONG);
  await expect(rating(page, FIRST_SONG, "5 stars")).toBeVisible();
  await answer(true);
  await expect(rating(page, FIRST_SONG, "4 stars")).toBeVisible();
});

test("a rating refused before the song's own has loaded does not stay", async ({ page }) => {
  if (stack === null) return;

  await signIn(page, await createPerson(stack, "rater", "member"));

  const { answer, holdReads, releaseReads } = await holdRatings(page);

  await openAlbum(page);
  holdReads();
  await openSongMenu(page, FIRST_SONG);

  const loading = page.getByRole("group", { name: `Rate ${FIRST_SONG}`, exact: true });

  await loading.getByRole("menuitemradio", { name: "4 stars", exact: true }).click();
  await answer(true);
  await expect(page.getByText("The rating was refused")).toBeVisible();
  await expect(loading).toBeVisible();

  // A choice still on its way shows as soon as the song's own rating has loaded.
  await loading.getByRole("menuitemradio", { name: "2 stars", exact: true }).click();
  releaseReads();
  await expect(rating(page, FIRST_SONG, "2 stars")).toBeVisible();
  await answer(false);
  await page.reload();
  await openSongMenu(page, FIRST_SONG);
  await expect(rating(page, FIRST_SONG, "2 stars")).toBeVisible();
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("a finger rates a song, and each star is its own target", async ({ page }) => {
    if (stack === null) return;

    await signIn(page, await createPerson(stack, "rater", "member"));
    await openAlbum(page);
    await page
      .getByRole("main")
      .getByRole("button", { name: `More actions for ${FIRST_SONG}` })
      .tap();

    const third = page.getByRole("menuitemradio", { name: "3 stars", exact: true });

    await expect.poll(async () => (await third.boundingBox())?.width).toBeGreaterThanOrEqual(44);
    await third.tap();
    await expect(rating(page, FIRST_SONG, "3 stars")).toBeVisible();
  });
});
