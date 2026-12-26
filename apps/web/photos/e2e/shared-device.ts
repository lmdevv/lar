import type { PlatformSdk } from "@lar-media/sdk/promise";
import type { Page } from "@playwright/test";
import { Brand } from "effect";

import { createPerson, signIn, signInClient } from "./people";
import type { Person } from "./people";
import type { StackEnv } from "./stack-env";

type DeviceRowId = Parameters<PlatformSdk["core"]["devices"]["registry"]["setMode"]>[0]["deviceId"];

/** The id this browser is registered by, from where the account client keeps it. */
const deviceIdOf = (page: Page): Promise<string> =>
  page.evaluate(
    () =>
      new Promise<string>((resolve, reject) => {
        const opening = indexedDB.open("lar");

        opening.addEventListener("error", () => reject(new Error("IndexedDB did not open")));
        opening.addEventListener("success", () => {
          const read = opening.result.transaction("kv").objectStore("kv").get("lar.device");

          read.addEventListener("error", () => reject(new Error("IndexedDB did not read")));
          read.addEventListener("success", () => {
            resolve(/"id":"([^"]+)"/u.exec(String(read.result))?.[1] ?? "");
          });
        });
      }),
  );

/**
 * Makes the page's browser a shared device and opens `person`'s tile on it.
 *
 * @returns A step that takes the person off every shared device again.
 */
export const openTile = async (
  page: Page,
  stack: StackEnv,
  person: Person,
): Promise<() => Promise<void>> => {
  const admin = await createPerson(stack, "admin");
  const platform = await signInClient(stack, person);
  const { userId } = await platform.core.auth.sessions.current();

  await platform.core.devices.tiles.setListed({ userId, listed: true });
  await signIn(page, admin);

  const host = await signInClient(stack, admin);

  await host.core.devices.registry.setMode({
    deviceId: Brand.nominal<DeviceRowId>()(await deviceIdOf(page)),
    mode: "shared",
  });
  await host.dispose();
  await page.goto("/");
  await page.getByRole("button", { name: person.username, exact: true }).click();
  await page.getByRole("heading", { name: `Hi, ${person.username}.` }).waitFor();

  return async () => {
    await platform.core.devices.tiles.setListed({ userId, listed: false });
    await platform.dispose();
  };
};
