import { expect, test } from "@playwright/test";

import { NO_STACK, createPerson, reachableStack, signIn } from "./people";

const stack = await reachableStack();

test.skip(stack === null, NO_STACK);

test("shows the change waiting to sync when the library connection drops", async ({ page }) => {
  if (stack === null) return;

  await signIn(page, await createPerson(stack, "reconnect", "member"));

  let connected = true;
  let dropped = false;

  await page.routeWebSocket(
    (url) => url.host === new URL(stack.platformUrl).host,
    async (route) => {
      if (!connected) {
        await route.close({ code: 1011 });

        return;
      }

      const server = route.connectToServer();

      route.onMessage((message) => {
        if (!dropped && String(message).includes('"udfPath":"music/playlists:create"')) {
          dropped = true;
          connected = false;
          void route.close({ code: 1011 });

          return;
        }

        server.send(message);
      });
    },
  );
  await page.goto("/music/");
  await expect(page.getByRole("link", { name: "Albums", exact: true })).toBeVisible();

  const notice = page.locator('[role="status"]').filter({ hasText: "Reconnecting to Lar" });

  await expect(notice).toBeHidden();
  await page.getByRole("button", { name: "New playlist" }).click();
  await page.getByLabel("Name", { exact: true }).fill("Synced after reconnecting");
  await page.getByRole("button", { name: "Create", exact: true }).click();

  await expect(notice).toContainText("1 change waiting to sync.");
  connected = true;
  await expect(page.getByRole("heading", { name: "Synced after reconnecting" })).toBeVisible();
  await expect(notice).toBeHidden();
});
