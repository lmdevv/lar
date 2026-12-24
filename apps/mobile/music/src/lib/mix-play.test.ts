import { TransportError } from "@lar-media/sdk/effect";
import { describe, expect, it } from "vitest";

import { SERVER_AWAY } from "@/player/phone-sources";

import { EMPTY_MIX, tapMix } from "./mix-play";
import { asTrackId } from "@lar-media/music-core/models";

const SONGS = [asTrackId("t3"), asTrackId("t1"), asTrackId("t2")];

const never = <A>(): Promise<A> => new Promise<A>(() => {});

describe("tapMix", () => {
  it("plays the mix's songs in the order they came", async () => {
    await expect(tapMix(() => Promise.resolve({ trackIds: SONGS }), true)).resolves.toEqual({
      kind: "play",
      trackIds: SONGS,
    });
  });

  it("says so when the mix holds no songs", async () => {
    await expect(tapMix(() => Promise.resolve({ trackIds: [] }), true)).resolves.toEqual({
      kind: "failed",
      message: EMPTY_MIX,
    });
  });

  it("fails at once without the server, reading nothing", async () => {
    let reads = 0;

    const outcome = await tapMix(() => {
      reads += 1;

      return Promise.resolve({ trackIds: SONGS });
    }, false);

    expect(outcome).toEqual({ kind: "failed", message: SERVER_AWAY });
    expect(reads).toBe(0);
  });

  it("gives up on a read the server leaves unanswered", async () => {
    await expect(tapMix(never, true, 5)).resolves.toEqual({
      kind: "failed",
      message: SERVER_AWAY,
    });
  });

  it("shows a failed read's own line", async () => {
    const dropped = new TransportError({
      operation: "music.library.mix",
      message: "socket closed",
      cause: null,
    });

    await expect(tapMix(() => Promise.reject(dropped), true)).resolves.toEqual({
      kind: "failed",
      message: "Can't reach the server. Check the connection and try again.",
    });
  });
});
