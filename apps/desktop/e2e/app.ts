import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { _electron } from "@playwright/test";
import type { ElectronApplication, Page } from "@playwright/test";

import { BRANDS } from "../src/brands";
import type { AppId } from "../src/brands";

const desktop = join(import.meta.dirname, "..");

/** The packaged app's executable in `release/<app>/`, as electron-builder leaves it unpacked. */
const packagedExecutable = (id: AppId): string => {
  const { name, executableName } = BRANDS[id];
  const release = join(desktop, "release", id);

  const candidates: Partial<Record<NodeJS.Platform, ReadonlyArray<string>>> = {
    darwin: ["mac-arm64", "mac"].map((folder) =>
      join(release, folder, `${name}.app`, "Contents", "MacOS", name),
    ),
    win32: [join(release, "win-unpacked", `${name}.exe`)],
    linux: ["linux-unpacked", "linux-arm64-unpacked"].map((folder) =>
      join(release, folder, executableName),
    ),
  };

  const found = (candidates[process.platform] ?? []).find((path) => existsSync(path));

  if (found === undefined) {
    throw new Error(`No packaged ${name} in ${release}: run \`pnpm package ${id}\` first`);
  }

  return found;
};

/** A new, empty folder for an app's saved data. */
export const freshUserData = (): string => mkdtempSync(join(tmpdir(), "lar-desktop-e2e-"));

/** Starts the app `id` with its saved data in `userData`. */
export const launch = (id: AppId, userData: string): Promise<ElectronApplication> => {
  const electron = process.env["E2E_ELECTRON"];
  const userDataArgument = `--user-data-dir=${userData}`;

  return electron === undefined || electron === ""
    ? _electron.launch({ executablePath: packagedExecutable(id), args: [userDataArgument] })
    : _electron.launch({
        executablePath: electron,
        args: [join(desktop, "dist", id), userDataArgument],
      });
};

/** Types `address` on the setup page and connects. */
export const connect = async (window: Page, address: string): Promise<void> => {
  const field = window.getByLabel("Server");

  await field.fill(address);
  await field.press("Enter");
};

/**
 * Keeps every URL the app hands to the system browser in a list, instead of opening it, and
 * returns a reader of that list.
 */
export const recordOpenedUrls = async (
  app: ElectronApplication,
): Promise<() => Promise<ReadonlyArray<string>>> => {
  const opened = await app.evaluateHandle(({ shell }) => {
    const urls: Array<string> = [];

    shell.openExternal = (url: string) => {
      urls.push(url);

      return Promise.resolve();
    };

    return urls;
  });

  return () => opened.jsonValue();
};

/**
 * Clicks the page's link named `name`. A link the app keeps out of its window starts a navigation
 * the app then stops, which Playwright's own click would wait on until it times out.
 */
export const clickLink = (page: Page, name: string): Promise<void> =>
  page.evaluate((text) => {
    [...document.links].find((link) => link.textContent === text)?.click();
  }, name);

/** Clicks a menu item by its id, as a person picks it from the app's menu. */
export const clickMenuItem = (app: ElectronApplication, id: string): Promise<void> =>
  app.evaluate(({ Menu }, itemId) => {
    Menu.getApplicationMenu()?.getMenuItemById(itemId)?.click();
  }, id);
