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

test("an error the music app's page threw reaches the server's log, named music", async ({
  page,
}) => {
  if (stack === null || admin === undefined) return;

  const platform = await signInClient(stack, admin);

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
  } finally {
    await platform.dispose();
  }
});
