import { describe, expect, it } from "vitest";

import { resetLink } from "./links";

const server = "http://100.94.55.81:8093";

describe("links", () => {
  it("builds the account client's reset link, the code after #", () => {
    expect(resetLink(server, "mr_abc.123")).toBe("http://100.94.55.81:8093/reset#mr_abc.123");
  });
});
