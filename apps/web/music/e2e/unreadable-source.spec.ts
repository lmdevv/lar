import { basename } from "node:path";

import { PlaybackSessionId } from "@lar-media/contracts/ids";
import { createMediaServer } from "@lar-media/sdk/promise";
import { expect, test } from "@playwright/test";
import { Option, Schema } from "effect";

import { audioSeconds, watchMedia } from "./audio";
import {
  FIRST_SONG,
  SECOND_SONG,
  makeFirstSongUnreadable,
  startMediaService,
  writeMusicLibrary,
} from "./media-service";
import { NO_STACK, addManagedLibrary, reachableStack, signIn, signInClient } from "./people";

const stack = await reachableStack();

const readSessionId = Schema.decodeUnknownOption(PlaybackSessionId);

test.skip(stack === null, NO_STACK);

test("an unreadable song reports an error without logging its path and the next song plays", async ({
  page,
}) => {
  if (stack === null) return;

  const library = await writeMusicLibrary();
  const media = await startMediaService(stack, library.root);

  let restore: (() => Promise<void>) | undefined;

  try {
    const { manager } = await addManagedLibrary(stack, library.root);
    const platform = await signInClient(stack, manager);

    await watchMedia(page);

    try {
      const list = await platform.music.albums.list({
        paginationOpts: { numItems: 30, cursor: null },
      });

      const album = list.page.find(({ title }) => title === library.album);

      if (album === undefined) throw new Error(`Scanned album not found: ${library.album}`);

      await signIn(page, manager);
      await page.goto(`/music/albums/${album.id}`);
      await expect(page.getByRole("heading", { name: library.album })).toBeVisible();

      // The scan must see a healthy file, and playback must have no cached encode to use.
      restore = await makeFirstSongUnreadable(library);

      const failed = page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname.startsWith("/media/music/stream/") &&
          response.status() >= 400,
      );

      await page.getByRole("row", { name: new RegExp(FIRST_SONG, "u") }).dblclick();
      const response = await failed;
      const checked = await page.request.get(response.url());
      expect(await checked.text()).not.toContain(basename(library.root));
      const trackId = new URL(response.url()).pathname.split("/").at(-1) ?? "";

      const player = page.getByRole("region", { name: "Player" });
      const alert = player.getByRole("alert");

      await expect.soft(alert).toBeVisible({ timeout: 20_000 });

      const server = createMediaServer({ url: stack.mediaUrl, session: platform.session });
      const exposed = await server.run("diagnostics.logs", { grep: basename(library.root) });
      expect.soft(exposed.records).toHaveLength(0);

      const { records } = await server.run("diagnostics.logs", { grep: trackId });
      const unreadable = records.find(({ message }) => message === "MusicRoutes.file_unreadable");
      expect.soft(unreadable?.annotations).toMatchObject({
        trackId,
        operation: "open",
        reason: "PermissionDenied",
        sessionId: expect.any(String),
      });

      const sessionId = readSessionId(unreadable?.annotations["sessionId"]);

      if (Option.isSome(sessionId)) {
        const timeline = await server.run("diagnostics.playback", {
          sessionId: sessionId.value,
        });

        expect(JSON.stringify(timeline)).toContain("the song's file could not be read");
        expect(JSON.stringify(timeline)).not.toContain(basename(library.root));
      }

      if (!(await alert.isVisible())) return;

      await expect(player.getByText("Couldn't play this song")).toBeVisible();
      await expect(alert.getByRole("button", { name: "Retry" })).toBeVisible();
      await alert.getByRole("button", { name: "Skip to next" }).click();
      await expect(player.getByText(SECOND_SONG)).toBeVisible();
      await expect.poll(() => audioSeconds(page)).toBeGreaterThan(0.5);
    } finally {
      await platform.dispose();
    }
  } finally {
    await restore?.();
    await media.stop();
  }
});
