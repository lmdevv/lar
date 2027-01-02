import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const convexRoot = fileURLToPath(new URL("../../../convex", import.meta.url));

const isInterface = (path: string): boolean => path === "auth.ts" || path.startsWith("core/auth/");

const sources = (): ReadonlyArray<string> =>
  readdirSync(convexRoot, { recursive: true, encoding: "utf8" }).filter(
    (path) => path.endsWith(".ts") && !path.startsWith("_generated/"),
  );

const READS_CALLER =
  /@convex-dev\/auth|getUserIdentity|getAuthUserId|getAuthSessionId|\bctx\.auth\b/u;

describe("the sign-in interface", () => {
  it("is the only core code that reads who is calling", () => {
    const outside = sources()
      .filter((path) => !isInterface(path))
      .filter((path) => READS_CALLER.test(readFileSync(join(convexRoot, path), "utf8")));

    expect(outside).toEqual([]);
  });
});
