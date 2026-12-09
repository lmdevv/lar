import { describe, expect, it } from "vitest";

import { isConnectAnswer } from "./setup-api";

describe("isConnectAnswer", () => {
  it("accepts the app's answers to connecting and nothing else", () => {
    expect(isConnectAnswer({ ok: true })).toBe(true);
    expect(isConnectAnswer({ ok: false, failure: "invalid" })).toBe(true);
    expect(isConnectAnswer({ ok: false, failure: "unreachable" })).toBe(true);

    for (const answer of [undefined, null, true, "ok", {}, { ok: "true" }, { ok: false }]) {
      expect(isConnectAnswer(answer)).toBe(false);
    }

    expect(isConnectAnswer({ ok: false, failure: "timeout" })).toBe(false);
  });
});
