import { Schema } from "effect";

const filter = Schema.optionalKey(
  Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
);

/** Directory filters combine. Genre matches a Radio Browser tag and bitrate is in kbps. */
export const DirectorySearch = Schema.Struct({
  query: filter,
  country: filter,
  language: filter,
  genre: filter,
  tag: filter,
  codec: filter,
  bitrate: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
  offset: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
});

/** Without pagination arguments the directory returns the first 50 matches. */
export interface DirectorySearch extends Schema.Schema.Type<typeof DirectorySearch> {}

/** Count matching stations for each value of the selected filter. */
export const DirectoryFacets = Schema.Struct({
  ...DirectorySearch.fields,
  facet: Schema.Literals(["country", "language", "genre", "tag", "codec", "bitrate"]),
});

/** The page applies to facet values after counting all matching stations. */
export interface DirectoryFacets extends Schema.Schema.Type<typeof DirectoryFacets> {}

/** Public station metadata. Only the media service handles stream addresses. */
export const DirectoryEntry = Schema.Struct({
  stationuuid: Schema.String.check(Schema.isUUID()),
  name: Schema.NonEmptyString,
  homepageUrl: Schema.NullOr(Schema.String),
  faviconUrl: Schema.NullOr(Schema.String),
  country: Schema.String,
  countryCode: Schema.String,
  language: Schema.String,
  codec: Schema.String,
  bitrate: Schema.Int,
  isHls: Schema.Boolean,
  tags: Schema.Array(Schema.String),
});

/** A directory record with the provider's preferred stream address for station creation. */
export const DirectoryStation = Schema.Struct({
  ...DirectoryEntry.fields,
  streamUrl: Schema.NonEmptyString,
});

/** Internal record for the media service. */
export interface DirectoryStation extends Schema.Schema.Type<typeof DirectoryStation> {}
