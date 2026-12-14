import { Conflict, Expired } from "@lar-media/contracts/errors";
import { describe, expect, it } from "vitest";

import { accountFailureLine, passwordProblem, passwordResetSubmission } from "./account-form";

describe("password reset submission", () => {
  it("ignores repeated submission while the first reset is waiting", async () => {
    const submit = passwordResetSubmission();
    const reply = Promise.withResolvers<void>();
    const sent: Array<string> = [];

    const reset = (): Promise<void> => {
      sent.push("reset");

      return reply.promise;
    };

    const fromButton = submit(reset);
    const fromReturn = submit(reset);

    reply.resolve();
    await Promise.all([fromButton, fromReturn]);
    await submit(reset);

    expect(sent).toEqual(["reset"]);
  });

  it("accepts a new submission after a failure", async () => {
    const submit = passwordResetSubmission();
    const problem = new Error("Server unavailable");
    const sent: Array<string> = [];

    await expect(
      submit(async () => {
        sent.push("first");
        throw problem;
      }),
    ).rejects.toThrow(problem);

    await submit(async () => {
      sent.push("retry");
    });

    expect(sent).toEqual(["first", "retry"]);
  });
});

describe("passwordProblem", () => {
  it("asks for 8 to 256 characters, counted in their NFKC form", () => {
    expect(passwordProblem("1234567")).toBe("Use at least 8 characters.");
    expect(passwordProblem("12345678")).toBeNull();
    expect(passwordProblem("x".repeat(257))).toBe("Use at most 256 characters.");
    expect(passwordProblem("ﬀﬀﬀﬀ")).toBeNull();
  });
});

describe("accountFailureLine", () => {
  it("reads a conflict as a username already taken", () => {
    expect(accountFailureLine(new Conflict({ message: "Username taken" }))).toBe(
      "That username is taken. Pick another.",
    );
  });

  it("shows the core's own explanation, else a generic line", () => {
    expect(accountFailureLine(new Expired({ message: "This invite has expired" }))).toBe(
      "This invite has expired",
    );
    expect(accountFailureLine("nope")).toBe("Something went wrong. Try again.");
  });
});
