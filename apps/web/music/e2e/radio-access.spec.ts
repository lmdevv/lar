import { expect, test } from "@playwright/test";

import { startMediaService, writeMusicLibrary } from "./media-service";
import { NO_STACK, createPerson, reachableStack, signInClient } from "./people";

const stack = await reachableStack();

test.skip(stack === null, NO_STACK);

test("the production server blocks a saved loopback station even with a valid ticket", async () => {
  if (stack === null) return;
  const library = await writeMusicLibrary();
  const media = await startMediaService(stack, library.root);

  try {
    const platform = await signInClient(
      stack,
      await createPerson(stack, "blocked-radio", "member"),
    );

    try {
      const station = await platform.music.radio.create({
        name: "Blocked",
        url: "http://127.0.0.1/live",
      });

      const ticket = await platform.music.radio.test(station);
      const url = new URL(ticket.testPath, stack.mediaUrl);
      url.searchParams.set("ticket", ticket.ticket);
      const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
      expect(response.status).toBe(403);
      expect(await response.text()).toBe("blocked");
      expect(await platform.music.radio.recent({})).toEqual([]);
      await platform.music.radio.remove(station);
    } finally {
      await platform.dispose();
    }
  } finally {
    await media.stop();
  }
});
