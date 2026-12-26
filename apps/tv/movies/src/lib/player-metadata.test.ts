import { expect, it } from "vitest";

import { playerMetadata } from "./player-metadata";

const episode = { seasonNumber: 1, episodeNumber: 2, name: "Half Loop" };

it("names a movie, an extra, and an episode under its show", () => {
  expect(playerMetadata({ titleName: "Sintel", episode: null, extraTitle: undefined })).toEqual({
    title: "Sintel",
  });
  expect(playerMetadata({ titleName: "Sintel", episode: null, extraTitle: "Trailer" })).toEqual({
    title: "Trailer",
  });
  expect(playerMetadata({ titleName: "Severance", episode, extraTitle: undefined })).toEqual({
    title: "Severance",
    artist: "S1, E2 · Half Loop",
  });
});
