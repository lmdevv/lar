import { createMediaServer } from "@lar-media/sdk/promise";
import type { PlatformSdk } from "@lar-media/sdk/promise";
import { expect, test } from "@playwright/test";
import { Schema } from "effect";

import { startMediaService, writeMusicLibrary } from "./media-service";
import type { MediaService } from "./media-service";
import { NO_STACK, createPerson, reachableStack, signIn, signInClient } from "./people";
import type { Person } from "./people";

const stack = await reachableStack();

test.skip(stack === null, NO_STACK);

test.describe.configure({ mode: "serial" });

const run = Date.now().toString(36);

let media: MediaService | undefined;

let admin: Person | undefined;

test.beforeAll(async () => {
  if (stack === null) return;

  const library = await writeMusicLibrary();

  media = await startMediaService(stack, library.root);
  admin = await createPerson(stack, "errors", "admin");
});

test.afterAll(async () => {
  await media?.stop();
});

const decodeLine = Schema.decodeUnknownSync(
  Schema.Struct({ app: Schema.String, kind: Schema.String, errorMessage: Schema.String }),
);

/** The apps' error reports in the retained log as `<app> <kind> <message>`, read by an admin. */
const keptErrors = async (platform: PlatformSdk): Promise<ReadonlyArray<string>> => {
  if (stack === null) return [];

  const server = createMediaServer({
    url: stack.mediaUrl,
    accessToken: platform.session.accessToken,
  });

  const { records } = await server.run("diagnostics.logs", { grep: "Client.error" });

  return records
    .map(({ annotations }) => decodeLine(annotations))
    .map(({ app, kind, errorMessage }) => `${app} ${kind} ${errorMessage}`);
};

test("music reports errors while the page is open and when it unloads", async ({ page }) => {
  if (stack === null || admin === undefined) return;

  const platform = await signInClient(stack, admin);
  const leaving = `music-pagehide-${run}`;
  const navigating = `music-navigating-${run}`;

  try {
    await signIn(page, admin);
    await page.goto("/music/");
    await expect(page.getByRole("navigation").first()).toBeVisible();

    await page.evaluate((message) => {
      setTimeout(() => {
        throw new Error(message);
      });
    }, `music-uncaught-${run}`);
    await page.evaluate((message) => {
      void Promise.reject(new Error(message));
    }, `music-rejection-${run}`);

    await expect
      .poll(() => keptErrors(platform))
      .toEqual(
        expect.arrayContaining([
          `music uncaught music-uncaught-${run}`,
          `music unhandled-rejection music-rejection-${run}`,
        ]),
      );
    const navigated = page.waitForURL((url) => url.pathname === "/");

    await page.evaluate(
      (messages) => {
        window.addEventListener(
          "pagehide",
          () => {
            sessionStorage.setItem("e2e-pagehide", messages.leaving);
            throw new Error(messages.leaving);
          },
          { once: true },
        );

        setTimeout(() => {
          window.location.assign("/");
          throw new Error(messages.navigating);
        });
      },
      { leaving, navigating },
    );

    // Leave the document immediately and look for the report from a separate session.
    await navigated;
    expect(await page.evaluate(() => sessionStorage.getItem("e2e-pagehide"))).toBe(leaving);
    await expect
      .poll(async () =>
        (await keptErrors(platform))
          .filter((line) => line.endsWith(leaving) || line.endsWith(navigating))
          .toSorted(),
      )
      .toEqual([`music uncaught ${navigating}`, `music uncaught ${leaving}`]);
  } finally {
    await platform.dispose();
  }
});
