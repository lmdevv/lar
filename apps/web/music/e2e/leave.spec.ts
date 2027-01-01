import { ASK_AFTER_MS } from "@lar-media/ui/lib/leave-warning";
import { devices, expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { Option, Schema } from "effect";

import { audioSeconds, watchMedia } from "./audio";
import { closeTab, stayWhenAsked } from "./closing";
import { FIRST_SONG, startMediaService, writeMusicLibrary } from "./media-service";
import type { MediaService } from "./media-service";
import { NO_STACK, addHouseholdLibrary, createPerson, reachableStack, signIn } from "./people";
import type { StackEnv } from "./stack-env";

const stack = await reachableStack();

test.skip(stack === null, NO_STACK);

test.describe.configure({ mode: "serial" });

let media: MediaService | undefined;

let album = "";

test.beforeAll(async () => {
  if (stack === null) return;

  // Long songs, so one is still playing when the page closes.
  const library = await writeMusicLibrary(120);

  album = library.album;
  media = await startMediaService(stack, library.root);
  await addHouseholdLibrary(stack, library.root);
});

test.afterAll(async () => {
  await media?.stop();
});

const SentMutation = Schema.fromJsonString(
  Schema.Struct({ type: Schema.Literal("Mutation"), udfPath: Schema.String }),
);

const decodeMutation = Schema.decodeUnknownOption(SentMutation);

/** Puts a gate on the page's connection to the core, open at first. Call it before the page opens. */
const gateServer = async (page: Page) => {
  let isHeld = false;
  let waiting: (() => void)[] = [];
  /** When each mutation the gate holds reached it, by its function. */
  const heldAt = new Map<string, number>();

  await page.routeWebSocket("**/sync", (route) => {
    const server = route.connectToServer();

    route.onMessage((message) => {
      if (!isHeld) {
        server.send(message);

        return;
      }

      const mutation = decodeMutation(message);

      if (Option.isSome(mutation) && !heldAt.has(mutation.value.udfPath)) {
        heldAt.set(mutation.value.udfPath, Date.now());
      }

      waiting.push(() => server.send(message));
    });
  });

  return {
    /** Keeps what the page sends from the core, with the connection open. */
    hold: () => {
      isHeld = true;
    },
    /** Hands the core everything held, in order. */
    release: () => {
      isHeld = false;

      for (const send of waiting) send();
      waiting = [];
    },
    /** How long the gate has held the first mutation to `path`; -1 when it holds none. */
    heldFor: (path: string): number => {
      const at = heldAt.get(path);

      return at === undefined ? -1 : Date.now() - at;
    },
  };
};

/** Opens Music, holds the server back, and creates a playlist that has waited long enough to ask. */
const createHeldPlaylist = async (page: Page, env: StackEnv, name: string) => {
  await signIn(page, await createPerson(env, "leaver", "member"));
  await page.clock.install();

  const server = await gateServer(page);

  await page.goto("/music/");
  await expect(page.getByRole("link", { name: "Albums", exact: true })).toBeVisible();

  server.hold();
  await page.getByRole("button", { name: "New playlist" }).click();
  await page.getByLabel("Name", { exact: true }).fill(name);
  await page.getByRole("button", { name: "Create", exact: true }).click();
  await expect.poll(() => server.heldFor("music/playlists:create")).toBeGreaterThanOrEqual(0);
  await page.clock.fastForward(ASK_AFTER_MS);

  return server;
};

test("closing asks while a new playlist waits for the server, and no more once it arrived", async ({
  page,
}) => {
  if (stack === null) return;

  const server = await createHeldPlaylist(page, stack, "Not lost");

  expect(await stayWhenAsked(page)).toBe("beforeunload");

  server.release();
  await expect(page.getByRole("heading", { name: "Not lost" })).toBeVisible();
  expect(await closeTab(page)).toBe(false);
});

test.describe("in Electron", () => {
  test.use({ userAgent: `${devices["Desktop Chrome"].userAgent} Electron/45.0.0` });

  test("closing never asks, since the window would stay open without a question", async ({
    page,
  }) => {
    if (stack === null) return;

    await createHeldPlaylist(page, stack, "Lost");
    expect(await closeTab(page)).toBe(false);
  });
});

for (const answers of [true, false]) {
  test(`closing in the middle of a song never asks, with the server ${answers ? "answering" : "held back"}`, async ({
    page,
  }) => {
    if (stack === null) return;

    await watchMedia(page);
    await signIn(page, await createPerson(stack, "listener", "member"));

    const server = await gateServer(page);

    await page.goto("/music/albums");
    await page.getByRole("link", { name: album }).first().click();
    await page
      .getByRole("main")
      .getByRole("row", { name: new RegExp(FIRST_SONG, "u") })
      .dblclick();
    await expect.poll(() => audioSeconds(page), { timeout: 30_000 }).toBeGreaterThan(0.5);

    if (!answers) {
      server.hold();
      await page
        .getByRole("region", { name: "Player" })
        .getByRole("button", { name: "Next", exact: true })
        .click();

      // The skip and the player's own report both wait longer than a person's change may.
      await expect
        .poll(
          () =>
            Math.min(
              server.heldFor("music/queue:jump"),
              server.heldFor("core/connect/player:report"),
            ),
          { timeout: 30_000 },
        )
        .toBeGreaterThan(ASK_AFTER_MS);
    }

    expect(await closeTab(page)).toBe(false);
  });
}
