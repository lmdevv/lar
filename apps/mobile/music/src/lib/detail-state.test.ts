import { Forbidden, InvalidArgs, NotFound } from "@lar-media/contracts/errors";
import { combinePages } from "@lar-media/mobile-core/pages";
import type { PageState } from "@lar-media/mobile-core/pages";
import { TransportError } from "@lar-media/sdk/effect";
import type { CallError } from "@lar-media/sdk/effect";
import { afterEach, describe, expect, it } from "vitest";

import { detailStateOf, rowsRead } from "./detail-state";
import {
  followRelease,
  GENERIC_LINE,
  stopFollowing,
  unreadableAnswer,
  UPDATE_LINE,
} from "./test-release";

describe("detail state", () => {
  it("is loading until the read settles", () => {
    expect(detailStateOf(undefined, "Couldn’t load")).toEqual({ kind: "loading" });
  });

  it("is ready with the record", () => {
    expect(detailStateOf({ title: "Blue Lines" }, "Couldn’t load")).toEqual({
      kind: "ready",
      detail: { title: "Blue Lines" },
    });
  });

  it("is unavailable when the record is gone or access was removed", () => {
    const gone = new NotFound({ message: "refused: not_found" });
    const closed = new Forbidden({ message: "refused: forbidden" });

    expect(detailStateOf(gone, "Couldn’t load")).toEqual({ kind: "unavailable" });
    expect(detailStateOf(closed, "Couldn’t load")).toEqual({ kind: "unavailable" });
  });

  it("keeps the server's reason for any other failure, or the fallback without one", () => {
    expect(
      detailStateOf(new InvalidArgs({ message: "refused: invalid" }), "Couldn’t load"),
    ).toEqual({
      kind: "failed",
      message: "refused: invalid",
    });
    expect(detailStateOf(new Error("socket closed"), "Couldn’t load")).toEqual({
      kind: "failed",
      message: "Couldn’t load",
    });
  });
});

const FALLBACK = "Couldn’t load this album.";

afterEach(stopFollowing);

const unreadable = () => unreadableAnswer("music.albums.tracks");

const rows = (isDone: boolean): PageState<string, CallError> => ({
  status: "success",
  data: { page: ["Unfinished Sympathy"], isDone, continueCursor: "next" },
});

const failed = (error: CallError): PageState<string, CallError> => ({
  status: "error",
  error,
  retry: () => undefined,
});

/** The album page's state when its songs' pages are `pages`, and the album itself answered. */
const pageWithRows = (pages: ReadonlyArray<PageState<string, CallError>>) => {
  const read = rowsRead(combinePages(pages, () => undefined));

  return detailStateOf(read, FALLBACK);
};

describe("a page whose songs fail", () => {
  it("asks to update the app when the first or a later page can't be read and the server is newer", async () => {
    await followRelease("0.10.0");

    expect(pageWithRows([failed(unreadable())])).toEqual({ kind: "failed", message: UPDATE_LINE });
    expect(pageWithRows([rows(false), failed(unreadable())])).toEqual({
      kind: "failed",
      message: UPDATE_LINE,
    });
  });

  it("keeps the generic line for an unreadable page when the releases match", async () => {
    await followRelease("0.9.0");

    expect(pageWithRows([rows(false), failed(unreadable())])).toEqual({
      kind: "failed",
      message: GENERIC_LINE,
    });
  });

  it("keeps the page's own line for any other failure", async () => {
    await followRelease("0.10.0");

    const dropped = new TransportError({
      operation: "music.albums.tracks",
      message: "socket closed",
      cause: null,
    });

    const gone = new NotFound({ message: "refused: not_found" });

    expect(pageWithRows([rows(false), failed(dropped)])).toEqual({
      kind: "failed",
      message: FALLBACK,
    });
    expect(pageWithRows([failed(gone)])).toEqual({ kind: "failed", message: FALLBACK });
  });
});
