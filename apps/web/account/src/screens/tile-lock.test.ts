import { describe, expect, it } from "vitest";

import type { SharedTile } from "@/session/platform-types";

import { sharedPicker, tile } from "./people/fixtures";
import { methodFor, proversOf } from "./tile-lock";

type Locked = Extract<SharedTile["lock"], { readonly state: "locked" }>;

const lockOpenedBy = (opensWith: Locked["opensWith"]): Locked => ({
  state: "locked",
  because: ["admin-rule"],
  opensWith,
});

const SELF = lockOpenedBy("self");

const ADULT = lockOpenedBy("adult");

const EITHER = lockOpenedBy("self-or-adult");

const ada = tile("ada", { lock: SELF, code: "ready" });

const mia = tile("mia", { kid: true, lock: ADULT });

const dad = tile("dad", { code: "off" });

const mom = tile("mom");

const leo = tile("leo", { kid: true });

describe("proversOf", () => {
  const picker = sharedPicker([ada, mia, dad, mom, leo]);

  it("takes only the person's own proof for a self lock", () => {
    expect(proversOf(picker, ada, SELF)).toEqual([ada]);
  });

  it("takes any listed adult's, never a kid's, for an adult lock", () => {
    expect(proversOf(picker, mia, ADULT)).toEqual([ada, dad, mom]);
  });

  it("puts the person first, then the adults, when either opens it", () => {
    expect(proversOf(picker, mia, EITHER)).toEqual([mia, ada, dad, mom]);
  });
});

describe("methodFor", () => {
  it("starts on the code when it is ready, and keeps the choice", () => {
    expect(methodFor(ada, null)).toBe("code");
    expect(methodFor(ada, "password")).toBe("password");
  });

  it("uses the password when the code is unset or off here", () => {
    expect(methodFor(mom, "code")).toBe("password");
    expect(methodFor(dad, "code")).toBe("password");
  });
});
