import { Expired, InvalidArgs, NotFound } from "@lar-media/contracts/errors";
import { TransportError } from "@lar-media/sdk/effect";
import { describe, expect, it } from "vitest";

import { linkState } from "./link-state";

const until = (expiresAt: number) => ({ status: "success", data: { expiresAt } }) as const;

const refused = (error: Expired | InvalidArgs | NotFound | TransportError) =>
  ({ status: "error", error, retry: () => undefined }) as const;

describe("linkState", () => {
  it("takes the core's word, except an open link past its time", () => {
    expect(linkState({ status: "loading" }, 0)).toBe("loading");
    expect(linkState(until(10), 9)).toBe("open");
    expect(linkState(until(10), 10)).toBe("expired");
  });

  it("reads a used or run-out link as expired, one the core doesn't know as invalid", () => {
    expect(linkState(refused(new Expired({ message: "No longer works" })), 0)).toBe("expired");
    expect(linkState(refused(new NotFound({ message: "No such link" })), 0)).toBe("invalid");
  });

  it("reads a code the core can't parse as invalid", () => {
    expect(linkState(refused(new InvalidArgs({ message: "Malformed code" })), 0)).toBe("invalid");
  });

  it("does not call a link invalid when the server could not be asked", () => {
    const dropped = new TransportError({
      operation: "core.accounts.invites.lookup",
      message: "socket closed",
      cause: null,
    });

    expect(linkState(refused(dropped), 0)).toBe("failed");
  });
});
