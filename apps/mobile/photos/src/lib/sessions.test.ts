import { Brand } from "effect";
import { describe, expect, it } from "vitest";

import { listedSessions, sessionLine, sessionName } from "./sessions";
import type { Session } from "./sessions";

const session = (name: string, fields: Partial<Session> = {}): Session => ({
  sessionId: Brand.nominal<Session["sessionId"]>()(name),
  kind: "password",
  name,
  device: null,
  scopes: ["account"],
  signedInAt: Date.UTC(2026, 9, 2, 12),
  expiresAt: Date.UTC(2027, 9, 2, 12),
  current: false,
  ...fields,
});

describe("the person's devices", () => {
  it("lists this one first and leaves API keys' sign-ins out", () => {
    const listed = listedSessions([
      session("laptop"),
      session("script", { kind: "apiKey" }),
      session("phone", { kind: "grant", current: true }),
      session("tv", { kind: "deviceCode" }),
    ]);

    expect(listed.map((each) => each.name)).toEqual(["phone", "laptop", "tv"]);
  });

  it("names a browser that gave no name by how it signed in", () => {
    expect(sessionName({ name: null })).toBe("Password sign-in");
    expect(sessionName({ name: "TV" })).toBe("TV");
  });

  it("says which one is in hand, and when the others signed in", () => {
    expect(sessionLine(session("phone", { current: true }), "iPad")).toBe("This iPad");
    expect(sessionLine(session("tv"), "iPhone")).toContain("2026");
  });
});
