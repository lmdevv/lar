import {
  Conflict,
  Forbidden,
  Internal,
  InvalidArgs,
  NotFound,
  RateLimited,
  Unauthenticated,
} from "@lar-media/contracts/errors";
import { describe, expect, it } from "vitest";

import { FileRefused } from "./file-refused";
import { troubleOf } from "./trouble";

const said = { message: "As the server says it" };

describe("what a failure means", () => {
  it("is for the file alone when it is about the file", () => {
    expect(troubleOf(new FileRefused("This file is empty."))).toEqual({
      why: "This file is empty.",
      again: false,
      meets: "none",
    });
    // Too many unfinished uploads, whose rest the files after it may be, or no room left in the
    // person's limit, which the files the server has already don't need.
    expect(troubleOf(new Conflict(said))).toEqual({
      why: "As the server says it.",
      again: true,
      meets: "none",
    });

    for (const cause of [new InvalidArgs(said), new NotFound(said)]) {
      expect(troubleOf(cause)).toEqual({
        why: "This file didn't arrive whole.",
        again: true,
        meets: "none",
      });
    }
  });

  it("is for files at least as large on a full disk", () => {
    expect(troubleOf(new RateLimited(said))).toEqual({
      why: "As the server says it.",
      again: true,
      meets: "larger",
    });
  });

  it("is for all files when it is about the server or the session, in words for a person", () => {
    // The photos folder is missing, say.
    expect(troubleOf(new Internal(said))).toEqual({
      why: "As the server says it.",
      again: true,
      meets: "all",
    });
    expect(troubleOf(new Unauthenticated(said))).toEqual({
      why: "The server doesn't take your sign-in. Try again, or sign in again.",
      again: true,
      meets: "all",
    });
    expect(troubleOf(new Forbidden(said))).toEqual({
      why: "You may not upload photos.",
      again: false,
      meets: "all",
    });
    expect(troubleOf(new Error("The worker did not start"))).toMatchObject({
      again: true,
      meets: "all",
    });
  });
});
