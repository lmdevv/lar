import { foldSearchText } from "@lar-media/music-core/search-text";

interface StationMatches<Saved, Entry> {
  readonly library: ReadonlyArray<Saved>;
  readonly directory: ReadonlyArray<Entry>;
}

/** A match by directory ID also finds saved stations that the listener has renamed. */
export function stationMatches<
  Saved extends { readonly name: string; readonly stationuuid: string | null },
  Entry extends { readonly stationuuid: string },
>(
  stations: ReadonlyArray<Saved>,
  entries: ReadonlyArray<Entry>,
  query: string,
): StationMatches<Saved, Entry> {
  const term = foldSearchText(query.trim());
  const found = new Set(entries.map((entry) => entry.stationuuid));
  const saved = new Set(stations.map((station) => station.stationuuid));

  return {
    library: stations.filter(
      (station) =>
        (station.stationuuid !== null && found.has(station.stationuuid)) ||
        (term !== "" && foldSearchText(station.name).includes(term)),
    ),
    directory: entries.filter((entry) => !saved.has(entry.stationuuid)),
  };
}
