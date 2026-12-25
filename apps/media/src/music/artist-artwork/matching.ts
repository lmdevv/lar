/**
 * Pure artist candidate disambiguation for remote artwork lookups. Corroborates name-matched
 * provider candidates against the artist's albums and tracks in the library and rejects ambiguous
 * ties or uncorroborated name-only collisions.
 */
import { canLookUpArtist, normalizeArtistLookupName } from "@lar-media/contracts/artist-artwork";

const LEADING_THE = /^the\s+/u;

const NON_WORD = /[^\p{L}\p{N}]+/gu;

const TRAILING_TAG = /\s*(?:\(([^()]*)\)|\[([^[\]]*)\])\s*$/u;

const EDITION_OR_FEATURE =
  /\b(?:deluxe|super\s+deluxe|expanded|special|anniversary|collector'?s?|limited|bonus|remaster(?:ed)?|reissue|edition|version|explicit|clean|single|ep|lp|live|acoustic|mono|stereo|instrumental|radio\s+edit|feat\.?|ft\.?|featuring|with|disc\s*\d+|cd\s*\d+|vol\.?\s*\d+|\d{4}\s+remaster|\d{4}\s+mix)\b/iu;

const GENERIC_ALBUMS: ReadonlySet<string> = new Set([
  "unknown album",
  "unknown",
  "singles",
  "greatest hits",
]);

/** Library catalog context used to corroborate remote artist candidates. */
export interface ArtistLibraryCatalog {
  readonly artistName: string;
  readonly albums: ReadonlyArray<string>;
  readonly tracks: ReadonlyArray<string>;
}

/** The album and track titles a provider lists for one candidate artist. */
export interface ArtistCandidateCatalog {
  readonly albums: ReadonlyArray<string>;
  readonly tracks: ReadonlyArray<string>;
}

const stripTrailingTags = (title: string): string => {
  let current = title.trim();

  for (;;) {
    const match = TRAILING_TAG.exec(current);

    if (match === null) return current;

    const inner = (match[1] ?? match[2] ?? "").trim();

    if (!EDITION_OR_FEATURE.test(inner)) return current;

    const prefix = current.slice(0, match.index).trim();

    if (prefix.length === 0) return current;

    current = prefix;
  }
};

/**
 * Normalizes an album or track title for cross-provider matching: strips trailing edition and
 * featured-artist tags, accent- and case-folds, replaces punctuation with spaces, and collapses
 * whitespace.
 */
export const normalizeCatalogTitle = (title: string): string =>
  normalizeArtistLookupName(stripTrailingTags(title))
    .replaceAll(NON_WORD, " ")
    .replaceAll(/\s+/gu, " ")
    .trim();

/**
 * Up to `limit` distinct albums worth searching a provider for: edition tags stripped, and names
 * many artists share, such as "Greatest Hits", left out.
 */
export const albumsToSearch = (
  albums: ReadonlyArray<string>,
  limit: number,
): ReadonlyArray<string> =>
  [...new Map(albums.map((album) => [normalizeCatalogTitle(album), album]))]
    .filter(([normalized]) => normalized.length > 0 && !GENERIC_ALBUMS.has(normalized))
    .slice(0, limit)
    .map(([, album]) => stripTrailingTags(album));

const withoutLeadingThe = (normalized: string): string =>
  normalized.replace(LEADING_THE, "").trim();

/**
 * Whether `candidateName` matches `queryName` after normalization, rejecting placeholder names and
 * allowing an optional leading `"The "` when the remaining stem is identical and non-empty.
 */
export const isExactArtistNameMatch = (queryName: string, candidateName: string): boolean => {
  if (!canLookUpArtist(queryName) || !canLookUpArtist(candidateName)) return false;

  const query = normalizeArtistLookupName(queryName);
  const candidate = normalizeArtistLookupName(candidateName);

  if (query === candidate) return true;

  const queryStem = withoutLeadingThe(query);
  const candidateStem = withoutLeadingThe(candidate);

  return queryStem.length > 0 && queryStem === candidateStem;
};

const titlesOf = (titles: ReadonlyArray<string>): ReadonlySet<string> =>
  new Set(titles.flatMap((title) => normalizeCatalogTitle(title) || []));

const albumsOf = (titles: ReadonlyArray<string>): ReadonlySet<string> =>
  titlesOf(titles).difference(GENERIC_ALBUMS);

/**
 * Picks the single winning candidate from `candidates`, whose names already match the artist's, or
 * `null` when none shares an album or track with the library or several tie for the top score. An
 * album counts 3 and a track 2. A library with no titles to compare takes an only candidate.
 */
export const pickDisambiguatedCandidate = <Candidate extends ArtistCandidateCatalog>(
  library: ArtistLibraryCatalog,
  candidates: ReadonlyArray<Candidate>,
): Candidate | null => {
  const albums = albumsOf(library.albums);
  const tracks = titlesOf(library.tracks);

  const scored = candidates.map((candidate) => ({
    candidate,
    score:
      albums.intersection(albumsOf(candidate.albums)).size * 3 +
      tracks.intersection(titlesOf(candidate.tracks)).size * 2,
  }));

  const top = Math.max(0, ...scored.map(({ score }) => score));

  if (top === 0 && albums.size + tracks.size > 0) return null;

  const [winner, ...ties] = scored.filter(({ score }) => score === top);

  return winner === undefined || ties.length > 0 ? null : winner.candidate;
};
