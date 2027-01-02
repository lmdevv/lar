import { describe, expect, it } from "vitest";

import { can, monogram, nameOf } from "./me";

describe("nameOf", () => {
  it("is the name the person chose, else their username", () => {
    expect(nameOf({ displayName: "Aiko Tanaka", username: "aiko" })).toBe("Aiko Tanaka");
    expect(nameOf({ displayName: null, username: "aiko" })).toBe("aiko");
  });
});

describe("monogram", () => {
  it("is the name's first character, whole", () => {
    expect(monogram(" aiko")).toBe("A");
    expect(monogram("🌸 Aiko")).toBe("🌸");
    expect(monogram(" ")).toBe("");
  });
});

describe("can", () => {
  it("goes by the scopes the session holds", () => {
    expect(can({ scopes: ["account", "photos:read"] }, "photos")).toBe(true);
    expect(can({ scopes: ["account", "photos:read"] }, "devices")).toBe(true);
    expect(can({ scopes: ["movies:play", "music:play"] }, "photos")).toBe(false);
    expect(can({ scopes: ["photos:read"] }, "devices")).toBe(false);
    expect(can({ scopes: ["photos:read"] }, "add")).toBe(false);
    expect(can({ scopes: ["photos:read", "photos:edit"] }, "add")).toBe(true);
  });
});
