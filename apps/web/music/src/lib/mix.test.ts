import type { Mix } from "@lar-media/player/home-shelves";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { artistMix, mixReads, mixSongs } from "./mix";
import { asArtistId, asTrackId } from "./models";
import type { TrackId } from "./models";

const mix: Mix = { kind: "genre", key: "Trip-Hop", title: "Trip-Hop mix", artUrl: null };

/** A `music.library.mix` that answers `trackIds` and records what each call asked for. */
const answering = (trackIds: ReadonlyArray<TrackId>) => {
  const asked: Array<{ readonly kind: string; readonly key: string; readonly day: string }> = [];

  return {
    asked,
    read: async (args: {
      readonly kind: Mix["kind"];
      readonly key: string;
      readonly day: string;
    }) => {
      asked.push(args);

      return { trackIds };
    },
  };
};

describe("mixSongs", () => {
  it("reads the mix for the local day of the tap", async () => {
    const reader = answering([asTrackId("a")]);

    await mixSongs(reader.read, mix, new Date(2026, 11, 31, 23, 59).getTime());
    await mixSongs(reader.read, mix, new Date(2027, 0, 1, 0, 1).getTime());

    expect(reader.asked).toEqual([
      { kind: "genre", key: "Trip-Hop", day: "2026-12-31" },
      { kind: "genre", key: "Trip-Hop", day: "2027-01-01" },
    ]);
  });

  it("plays the songs in the order the mix gave them", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(fc.string({ minLength: 1 }), { minLength: 1, maxLength: 50 }),
        async (ids) => {
          const songs = await mixSongs(answering(ids.map(asTrackId)).read, mix, Date.now());

          expect(songs.map((song) => song.id)).toEqual(ids);
        },
      ),
    );
  });

  it("fails, naming the mix, when it has no songs now", async () => {
    await expect(mixSongs(answering([]).read, mix, Date.now())).rejects.toThrow(
      "Trip-Hop mix has no songs to play right now.",
    );
  });

  it("fails as the read did", async () => {
    const failure = new Error("Can't reach the server.");

    await expect(mixSongs(() => Promise.reject(failure), mix, Date.now())).rejects.toBe(failure);
  });
});

describe("artistMix", () => {
  it("asks for the artist's own mix, titled as Home titles it", async () => {
    const reader = answering([asTrackId("a")]);
    const aurora = artistMix({ id: asArtistId("aurora"), name: "Aurora" });

    await mixSongs(reader.read, aurora, new Date(2026, 11, 27).getTime());

    expect(aurora.title).toBe("Aurora mix");
    expect(reader.asked).toEqual([{ kind: "artist", key: "aurora", day: "2026-12-27" }]);
  });
});

describe("mixReads", () => {
  const aurora = artistMix({ id: asArtistId("aurora"), name: "Aurora" });
  const boreal = artistMix({ id: asArtistId("boreal"), name: "Boreal" });

  it("plays inside the press and ignores every other press until the play settles", async () => {
    const reads = mixReads();
    const answer = Promise.withResolvers<void>();
    const played: Array<string> = [];

    const press = (pressed: Mix) =>
      reads.start(pressed, () => {
        played.push(pressed.title);

        return answer.promise;
      });

    const playing = press(aurora);

    expect(played).toEqual(["Aurora mix"]);
    expect(reads.current()).toBe("artist:aurora");
    expect(press(aurora)).toBeUndefined();
    expect(press(boreal)).toBeUndefined();

    answer.resolve();
    await playing;
    expect(reads.current()).toBeNull();

    await press(boreal);
    expect(played).toEqual(["Aurora mix", "Boreal mix"]);
  });

  it("tells every control as a mix starts and settles, until the control unmounts", async () => {
    const reads = mixReads();
    const header: Array<string | null> = [];
    const menu: Array<string | null> = [];

    reads.subscribe(() => header.push(reads.current()));
    const unmount = reads.subscribe(() => menu.push(reads.current()));
    const playing = reads.start(aurora, async () => undefined);

    unmount();
    await playing;

    expect(header).toEqual(["artist:aurora", null]);
    expect(menu).toEqual(["artist:aurora"]);
  });

  it("takes the next press after a play that failed", async () => {
    const reads = mixReads();

    await expect(
      reads.start(aurora, async () => {
        throw new Error("no answer");
      }),
    ).rejects.toThrow("no answer");

    expect(reads.current()).toBeNull();
  });
});
