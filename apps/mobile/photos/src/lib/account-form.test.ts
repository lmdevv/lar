import { Conflict, Expired, RateLimited, Unauthenticated } from "@lar-media/contracts/errors";
import { describe, expect, it } from "vitest";

import { accountFailureLine, passwordProblem, signInFailureLine } from "./account-form";

describe("passwordProblem", () => {
  it("asks for 8 to 256 characters, counted in their NFKC form", () => {
    expect(passwordProblem("1234567")).toBe("Use at least 8 characters.");
    expect(passwordProblem("12345678")).toBeNull();
    expect(passwordProblem("🌸".repeat(8))).toBeNull();
    expect(passwordProblem("ﬀﬀﬀﬀ")).toBeNull();
    expect(passwordProblem("x".repeat(257))).toBe("Use at most 256 characters.");
  });
});

describe("accountFailureLine", () => {
  it("reads a conflict as a username already taken, and shows the core's words otherwise", () => {
    expect(accountFailureLine(new Conflict({ message: "Username taken" }))).toBe(
      "That username is taken. Pick another.",
    );
    expect(accountFailureLine(new Expired({ message: "This invite has expired" }))).toBe(
      "This invite has expired",
    );
  });
});

describe("signInFailureLine", () => {
  it("says which of the two went wrong: the password, or too many tries", () => {
    expect(signInFailureLine(new Unauthenticated({ message: "Bad credentials" }))).toBe(
      "Username or password isn’t correct.",
    );
    expect(
      signInFailureLine(new RateLimited({ message: "Slow down", retryAfterSeconds: 60 })),
    ).toBe("Too many attempts. Wait a minute and try again.");
    expect(signInFailureLine("nope")).toBe("Something went wrong. Try again.");
  });
});
