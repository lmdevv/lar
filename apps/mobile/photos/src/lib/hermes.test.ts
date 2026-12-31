import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { MISSING_IN_HERMES } from "@lar-media/photos-core/testing/hermes";
import { expect, it } from "vitest";

const root = join(import.meta.dirname, "..");

it("ships no code that needs what Hermes lacks", () => {
  const shipped = readdirSync(root, { encoding: "utf8", recursive: true }).filter((name) =>
    /(?<!\.test)\.tsx?$/u.test(name),
  );

  expect(shipped.length).toBeGreaterThan(0);
  expect(
    shipped.filter((name) => MISSING_IN_HERMES.test(readFileSync(join(root, name), "utf8"))),
  ).toEqual([]);
});
