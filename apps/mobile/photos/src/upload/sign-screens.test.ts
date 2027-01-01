import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";

import { expect, it } from "vitest";

import { showsSign } from "./sign-screens";

const root = join(import.meta.dirname, "../app/(app)");

/** The path of each screen under the signed-in app, as `usePathname` gives it. */
const pathsOf = (folder: string): ReadonlyArray<string> =>
  readdirSync(join(root, folder), { encoding: "utf8", recursive: true })
    .filter((name) => name.endsWith(".tsx") && !name.endsWith("_layout.tsx"))
    .map((name) => (name.endsWith("index.tsx") ? dirname(name) : name.replace(/\.tsx$/u, "")))
    .map((name) => `/${name === "." ? "" : name}`.replaceAll(/\/\([a-z]+\)/gu, "") || "/");

it("has the sign on the tabs' own screens, unless a photo covers them, and on no other", () => {
  const tabs = pathsOf("(tabs)");
  const all = pathsOf("");

  expect(tabs.toSorted()).toEqual(["/", "/albums"]);
  expect(all).toContain("/your-account");
  expect(all.filter((path) => showsSign(path, false)).toSorted()).toEqual(["/", "/albums"]);
  expect(all.filter((path) => showsSign(path, true))).toEqual([]);
});
