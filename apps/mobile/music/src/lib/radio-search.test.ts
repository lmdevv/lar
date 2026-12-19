import { expect, it } from "vitest";

import { stationMatches } from "./radio-search";

const jazz = { name: "Télé Jazz", stationuuid: null };

const renamed = { name: "Work station", stationuuid: "one" };

const other = { name: "Night", stationuuid: "two" };

const stations = [jazz, renamed, other];

const entries = [{ stationuuid: "one" }, { stationuuid: "three" }];

it("finds manual and renamed stations first without offering to save them again", () => {
  expect(stationMatches(stations, entries, "  tele  ")).toEqual({
    library: [jazz, renamed],
    directory: [entries[1]],
  });
});

it("limits genre results to stations returned by Radio Browser", () => {
  expect(stationMatches(stations, entries, "")).toEqual({
    library: [renamed],
    directory: [entries[1]],
  });
});

it("finds saved stations by name even when the directory is offline", () => {
  expect(stationMatches(stations, [], "NIGHT")).toEqual({ library: [other], directory: [] });
});
