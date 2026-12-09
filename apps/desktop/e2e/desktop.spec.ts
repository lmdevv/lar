import { setTimeout } from "node:timers/promises";

import { expect, test } from "@playwright/test";

import manifest from "../package.json" with { type: "json" };
import { APP_IDS, BRANDS } from "../src/brands";
import { clickLink, clickMenuItem, connect, fakeSystemBrowser, freshUserData, launch } from "./app";
import { OUTSIDE_URL, silentHost, stalledHost, startFixture } from "./fixture-server";

for (const id of APP_IDS) {
  const brand = BRANDS[id];
  const other = BRANDS[id === "movies" ? "music" : "movies"];

  test.describe(brand.name, () => {
    test("connects from its first run and reopens that server on the next launch", async () => {
      const fixture = await startFixture();
      const userData = freshUserData();
      const app = await launch(id, userData);
      const page = await app.firstWindow();

      await expect(page.getByRole("heading", { name: brand.name })).toBeVisible();
      await expect(page.getByLabel("Server")).toHaveValue("");

      await connect(page, "ftp://nas");
      await expect(
        page.getByText("Enter a server address, such as https://cinema.home."),
      ).toBeVisible();

      await connect(page, await silentHost());
      await expect(page.getByText("Can't reach a Lar server at that address.")).toBeVisible();

      const stalled = await stalledHost();

      await connect(page, stalled.host);
      await expect(page.getByLabel("Server")).toBeDisabled();
      await expect(page.getByLabel("Server")).toBeEnabled();
      await expect(page.getByText("Can't reach a Lar server at that address.")).toBeVisible();
      stalled.close();

      await connect(page, `${fixture.host}${other.path}title/x`);
      await expect(page).toHaveURL(`${fixture.origin}${brand.path}`);
      await expect(
        page.getByRole("heading", { name: id === "movies" ? "Movies" : "Music" }),
      ).toBeVisible();
      expect(await page.evaluate(() => navigator.userAgent)).toContain(
        `${id === "movies" ? "LarMovies" : "LarMusic"}/${manifest.version}`,
      );

      await app.close();

      const relaunched = await launch(id, userData);
      const reopened = await relaunched.firstWindow();

      await expect(reopened).toHaveURL(`${fixture.origin}${brand.path}`);
      await relaunched.close();
      await fixture.stop();
    });

    test("keeps nothing and stays on the setup page when the server sends its app elsewhere", async () => {
      const fixture = await startFixture();
      const userData = freshUserData();
      const app = await launch(id, userData);
      const page = await app.firstWindow();

      fixture.answerPagesWith("elsewhere");
      await connect(page, fixture.host);
      await expect(page.getByText("Can't reach a Lar server at that address.")).toBeVisible();
      await expect(page.getByLabel("Server")).toBeEnabled();
      await app.close();

      const relaunched = await launch(id, userData);
      const reopened = await relaunched.firstWindow();

      await expect(reopened.getByLabel("Server")).toHaveValue("");

      fixture.answerPagesWith("page");
      await connect(reopened, fixture.host);
      await expect(reopened).toHaveURL(`${fixture.origin}${brand.path}`);

      await relaunched.close();
      await fixture.stop();
    });

    test("answers only the setup page that asked to connect", async () => {
      const late = await startFixture();
      const fixture = await startFixture();
      const userData = freshUserData();
      const app = await launch(id, userData);
      const page = await app.firstWindow();
      const lateHealth = late.holdHealth();

      await connect(page, late.host);
      await expect(page.getByLabel("Server")).toBeDisabled();

      await clickMenuItem(app, "change-server");
      await connect(page, fixture.host);
      await expect(page).toHaveURL(`${fixture.origin}${brand.path}`);

      await lateHealth.release();
      // Time for the late answer to reach the app, which would load that server within it.
      await setTimeout(1000);
      expect(page.url()).toBe(`${fixture.origin}${brand.path}`);
      await app.close();

      const relaunched = await launch(id, userData);

      await expect(await relaunched.firstWindow()).toHaveURL(`${fixture.origin}${brand.path}`);
      await relaunched.close();
      await late.stop();
      await fixture.stop();
    });

    test("keeps the server's pages and comes back from the app picker", async () => {
      const fixture = await startFixture();
      const app = await launch(id, freshUserData());
      const page = await app.firstWindow();

      await connect(page, fixture.host);
      await expect(page).toHaveURL(`${fixture.origin}${brand.path}`);

      await clickLink(page, "Account");
      await expect(page).toHaveURL(`${fixture.origin}/`);
      await page.getByRole("button", { name: "Sign in" }).click();
      await expect(page).toHaveURL(`${fixture.origin}${brand.path}`);

      await app.close();
      await fixture.stop();
    });

    test("sends the other app, other sites, and mail to the system browser", async () => {
      test.skip(
        process.platform !== "linux",
        "Electron opens the system browser through xdg-open only on Linux, where the test brings its own",
      );

      const fixture = await startFixture();
      const browser = fakeSystemBrowser();
      const app = await launch(id, freshUserData(), browser);
      const page = await app.firstWindow();

      await connect(page, fixture.host);
      await expect(page).toHaveURL(`${fixture.origin}${brand.path}`);

      const opensOutside = async (name: string, url: string): Promise<void> => {
        await clickLink(page, name);
        await expect.poll(() => browser.opened().at(-1)).toBe(url);
        expect(page.url()).toBe(`${fixture.origin}${brand.path}`);
      };

      const otherUrl = `${fixture.origin}${other.path}`;

      await opensOutside(id === "movies" ? "Music" : "Movies", otherUrl);
      await opensOutside("Outside", OUTSIDE_URL);
      await opensOutside("Mail", "mailto:owner@example.com");
      expect(browser.opened()).toStrictEqual([otherUrl, OUTSIDE_URL, "mailto:owner@example.com"]);

      await app.close();
      await fixture.stop();
    });

    test("shows the unreachable page when the server stops or fails, and Retry comes back", async () => {
      const fixture = await startFixture();
      const app = await launch(id, freshUserData());
      const page = await app.firstWindow();

      await connect(page, fixture.host);
      await expect(page).toHaveURL(`${fixture.origin}${brand.path}`);

      await fixture.stop();
      await page.evaluate(() => {
        window.location.reload();
      });
      await expect(
        page.getByRole("heading", { name: `Can't reach ${fixture.host}` }),
      ).toBeVisible();

      await fixture.restart();
      await page.getByRole("button", { name: "Retry" }).click();
      await expect(page).toHaveURL(`${fixture.origin}${brand.path}`);

      fixture.answerPagesWith("server-error");
      await page.evaluate(() => {
        window.location.reload();
      });
      await expect(
        page.getByRole("heading", { name: `Can't reach ${fixture.host}` }),
      ).toBeVisible();

      fixture.answerPagesWith("page");
      await page.getByRole("button", { name: "Retry" }).click();
      await expect(page).toHaveURL(`${fixture.origin}${brand.path}`);

      await app.close();
      await fixture.stop();
    });

    test("Change Server… shows the setup page with the saved server filled in", async () => {
      const fixture = await startFixture();
      const app = await launch(id, freshUserData());
      const page = await app.firstWindow();

      await connect(page, fixture.host);
      await expect(page).toHaveURL(`${fixture.origin}${brand.path}`);

      await clickMenuItem(app, "change-server");
      await expect(page.getByLabel("Server")).toHaveValue(fixture.origin);

      await app.close();
      await fixture.stop();
    });
  });
}
