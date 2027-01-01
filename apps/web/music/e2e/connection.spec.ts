import type { WebSocketRoute } from "@playwright/test";
import { expect, test } from "@playwright/test";

import { stayWhenAsked } from "./closing";
import { NO_STACK, createPerson, reachableStack, signIn } from "./people";

const stack = await reachableStack();

test.skip(stack === null, NO_STACK);

test("counts only unsynced edits across a library outage", async ({ page }) => {
  if (stack === null) return;

  await signIn(page, await createPerson(stack, "reconnect", "member"));
  await page.clock.install();

  let socket: WebSocketRoute | undefined;

  await page.routeWebSocket("**/sync", async (route) => {
    if (socket !== undefined) {
      await route.close({ code: 1011 });

      return;
    }

    socket = route;
    route.connectToServer();
  });
  await page.goto("/music/");
  await expect(page.getByRole("link", { name: "Albums", exact: true })).toBeVisible();

  const notice = page.locator('[role="status"]').filter({ hasText: "Reconnecting to Lar" });

  const disconnect = async () => {
    await socket?.close({ code: 1011 });
    await expect(notice).toBeVisible();
  };

  await expect(notice).toBeHidden();
  await disconnect();

  // Cross two ten-second Connect heartbeats with no edits.
  await page.clock.runFor(21_000);
  await expect(notice).toHaveText("Reconnecting to Lar…");

  await page.getByRole("button", { name: "New playlist" }).click();
  await page.getByLabel("Name", { exact: true }).fill("Synced after reconnecting");
  await page.getByRole("button", { name: "Create", exact: true }).click();

  await expect(notice).toContainText("1 change waiting to sync.");
  expect(await stayWhenAsked(page)).toBe("beforeunload");
  socket = undefined;
  await page.clock.fastForward(30_000);
  await expect(page.getByRole("heading", { name: "Synced after reconnecting" })).toBeVisible();
  await expect(notice).toBeHidden();

  await disconnect();
  await expect(notice).toHaveText("Reconnecting to Lar…");
});
