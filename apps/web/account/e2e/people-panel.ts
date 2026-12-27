import { expect } from "@playwright/test";
import type { Page } from "@playwright/test";

/** Opens `username`'s panel on the admin's Users page, loading more people until they show. */
export const managePerson = async (page: Page, username: string): Promise<void> => {
  const people = page.getByRole("region", { name: "People" });
  const manage = people.getByRole("button", { name: `Manage ${username}`, exact: true });
  const more = people.getByRole("button", { name: "Load more", disabled: false });

  await expect(manage.or(more).first()).toBeVisible();

  if (await manage.isVisible()) {
    await manage.click();

    return;
  }

  await more.click();
  await managePerson(page, username);
};
