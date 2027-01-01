import { describe, expect, it } from "vitest";

import { asTrackId } from "./models";
import { startPlay } from "./start-play";
import type { PlayOptions, PlaySource } from "./start-play";

const songs = ["a", "b", "c"].map((id) => ({ id: asTrackId(id) }));

/**
 * A player that records each call, and a load of the songs held until the test lets it answer,
 * like an album's pages still on their way.
 */
const setup = () => {
  const calls: Array<string> = [];
  const held = Promise.withResolvers<typeof songs>();

  const player = {
    primeOutput: () => {
      calls.push("prime");
    },
    // A shuffled play starts from a random song, so its index stays out of the record.
    playTracks: async (ids: ReadonlyArray<string>, index?: number, shuffle?: boolean) => {
      const at = index === undefined || shuffle === true ? "" : `:index=${index}`;
      const order = shuffle === undefined ? "" : `:shuffle=${shuffle}`;

      calls.push(`play:${ids.join(",")}${at}${order}`);
    },
  };

  /** Starts the load, as a tap does before it hands the songs on. */
  const load = (): Promise<typeof songs> => {
    calls.push("load");

    return held.promise;
  };

  return {
    calls,
    player: () => player,
    load,
    answer: () => {
      held.resolve(songs);
    },
  };
};

/**
 * A tap that holds its songs and one that loads them, and what runs synchronously inside each: the
 * load's request, if any, then the priming, and none of the core calls that follow the await.
 */
const taps: ReadonlyArray<{
  readonly name: string;
  readonly loads: boolean;
  readonly options: PlayOptions;
  readonly inTap: ReadonlyArray<string>;
}> = [
  {
    name: "a song row, a search result, a playlist",
    loads: false,
    options: { index: 1 },
    inTap: ["prime"],
  },
  {
    name: "an album or artist card",
    loads: true,
    options: { shuffle: false },
    inTap: ["load", "prime"],
  },
];

describe("startPlay", () => {
  it.each(taps)("primes the output inside the tap before any await: $name", async (tap) => {
    const { calls, player, load, answer } = setup();
    const source: PlaySource = tap.loads ? load() : songs;

    const started = startPlay(player, source, tap.options);

    expect(calls).toStrictEqual(tap.inTap);

    answer();
    await started;

    expect(calls.at(-1)).toMatch(/^play:a,b,c/u);
    expect(calls.filter((call) => call === "prime")).toHaveLength(1);
  });

  it("plays shuffled, in order, or from a song in the one play command, and plays nothing for an empty list", async () => {
    const { calls, player } = setup();

    await startPlay(player, songs, { shuffle: true });
    await startPlay(player, songs, { shuffle: false });
    await startPlay(player, songs, { index: 1 });
    await startPlay(player, [], {});

    expect(calls).toStrictEqual([
      "prime",
      "play:a,b,c:shuffle=true",
      "prime",
      "play:a,b,c:shuffle=false",
      "prime",
      "play:a,b,c:index=1",
      "prime",
    ]);
  });
});
