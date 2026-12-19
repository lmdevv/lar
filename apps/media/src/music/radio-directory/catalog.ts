import {
  type DirectoryFacets,
  type DirectorySearch,
  DirectoryStation,
} from "@lar-media/contracts/models/radio-directory";
import { flow, Option, Schema } from "effect";

import { stationUrl } from "./network.ts";

const csv = (text: string): ReadonlyArray<string> => [
  ...new Set(
    text
      .toLowerCase()
      .split(",")
      .map((part) => part.trim())
      .filter((value) => value.length > 0 && value.length <= 200),
  ),
];

const displayText = Schema.String.check(Schema.isPattern(/^(?!.*https?:\/\/)/isu));

const filterValue = displayText.check(Schema.isMaxLength(200));

const parseRow = Schema.decodeUnknownOption(
  Schema.Struct({
    lastcheckok: Schema.Literal(1),
    stationuuid: DirectoryStation.fields.stationuuid,
    name: displayText,
    url: Schema.String,
    url_resolved: Schema.optionalKey(Schema.String),
    homepage: Schema.optionalKey(Schema.String),
    favicon: Schema.optionalKey(Schema.String),
    country: Schema.optionalKey(filterValue),
    countrycode: Schema.optionalKey(filterValue),
    language: Schema.optionalKey(filterValue),
    tags: Schema.optionalKey(displayText.check(Schema.isMaxLength(1024))),
    codec: Schema.optionalKey(filterValue),
    bitrate: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    hls: Schema.optionalKey(Schema.Int),
  }),
);

/** Decode one complete JSON array member, ignoring broken or unusable stations. */
export const stationOf = flow(parseRow, (decoded): DirectoryStation | null => {
  if (Option.isNone(decoded)) return null;
  const source = decoded.value;
  const name = source.name.trim();

  const original = stationUrl(source.url);
  const resolved = source.url_resolved?.trim();
  const streamUrl = resolved === undefined || resolved === "" ? original : stationUrl(resolved);

  if (streamUrl === null || name.length === 0 || name.length > 120 || /\p{Cc}/u.test(name))
    return null;

  const metadataUrl = (text: string | undefined) => {
    const url = stationUrl(text ?? "");

    return url === streamUrl || url === original ? null : url;
  };

  return {
    stationuuid: source.stationuuid.toLowerCase(),
    name,
    streamUrl,
    homepageUrl: metadataUrl(source.homepage),
    faviconUrl: metadataUrl(source.favicon),
    country: source.country?.trim() ?? "",
    countryCode: source.countrycode?.trim().toUpperCase() ?? "",
    language: source.language?.trim() ?? "",
    tags: csv(source.tags ?? ""),
    codec: source.codec?.trim().toUpperCase() ?? "",
    bitrate: source.bitrate ?? 0,
    isHls: source.hls === 1,
  };
});

const matching = (args: DirectorySearch) => {
  const query = args.query?.toLowerCase();
  const country = args.country?.toLowerCase();
  const language = args.language?.toLowerCase();
  const tag = args.tag?.toLowerCase();
  const genre = args.genre?.toLowerCase();
  const codec = args.codec?.toUpperCase();

  return (station: DirectoryStation): boolean =>
    (query === undefined || station.name.toLowerCase().includes(query)) &&
    (country === undefined ||
      station.countryCode.toLowerCase() === country ||
      station.country.toLowerCase() === country) &&
    (language === undefined || csv(station.language).includes(language)) &&
    (tag === undefined || station.tags.includes(tag)) &&
    (genre === undefined || station.tags.includes(genre)) &&
    (codec === undefined || station.codec === codec) &&
    (args.bitrate === undefined || station.bitrate === args.bitrate);
};

const page = <A>(items: ReadonlyArray<A>, args: DirectorySearch) =>
  items.slice(args.offset ?? 0, (args.offset ?? 0) + (args.limit ?? 50));

/** All selected filters apply before pagination. */
export const search = (
  stations: ReadonlyArray<DirectoryStation>,
  args: DirectorySearch,
): ReadonlyArray<DirectoryStation> => page(stations.filter(matching(args)), args);

const values = {
  country: (station: DirectoryStation) => [
    station.countryCode === "" ? station.country : station.countryCode,
  ],
  language: (station: DirectoryStation) => csv(station.language),
  genre: (station: DirectoryStation) => station.tags,
  tag: (station: DirectoryStation) => station.tags,
  codec: (station: DirectoryStation) => [station.codec],
  bitrate: (station: DirectoryStation) => [String(station.bitrate)],
};

/** Count stations once per facet value, ordered by popularity then name. */
export const facets = (
  stations: ReadonlyArray<DirectoryStation>,
  args: DirectoryFacets,
): ReadonlyArray<{ readonly value: string; readonly count: number }> => {
  const counts = new Map<string, number>();
  const matches = matching(args);

  for (const station of stations) {
    if (!matches(station)) continue;

    for (const value of values[args.facet](station)) {
      if (value !== "") counts.set(value, (counts.get(value) ?? 0) + 1);
    }
  }

  const ordered = [...counts].toSorted(([a, x], [b, y]) => y - x || a.localeCompare(b));

  return page(ordered, args).map(([value, count]) => ({ value, count }));
};
