/**
 * Shared artist portrait and cover banner helpers used across Convex, the media server, web, and
 * mobile clients. Plain TypeScript with no Effect dependency so Convex functions can import it
 * directly.
 */
import type { ArtistArtworkSlot, ArtistArtworkSource } from "./models/music";
import { foldSearchText } from "./search-text";

export type { ArtistArtworkSlot, ArtistArtworkSource };

/** The largest artist portrait or cover banner the server stores. */
export const ARTIST_ARTWORK_MAX_BYTES = 12 * 1024 * 1024;

const LEADING_THE = /^the\s+/iu;

/** A letter or digit with its combining marks. Hermes, which runs the iOS apps, has no `Intl.Segmenter`. */
const INITIAL = /[\p{L}\p{N}]\p{M}*/u;

const ANY_CHARACTER = /\S\p{M}*/u;

/**
 * Generates 1 to 2 uppercase initials from an artist name for monogram avatars.
 *
 * Strips a leading `"The "` (case-insensitive) when another word follows, skips leading
 * punctuation within words, and keeps an accent with its letter.
 */
export const artistMonogram = (name: string): string => {
  const trimmed = name.trim();

  const initials = trimmed
    .replace(LEADING_THE, "")
    .normalize("NFC")
    .split(/\s+/u)
    .flatMap((word) => INITIAL.exec(word)?.[0] ?? [])
    .slice(0, 2);

  if (initials.length > 0) return initials.join("").toUpperCase();

  return ANY_CHARACTER.exec(trimmed)?.[0] ?? "?";
};

/** Artist fields needed to resolve avatar presentation. */
export interface ArtistAvatarInput {
  readonly id: string;
  readonly name: string;
  readonly artUrl: string | null;
  readonly portraitUrl?: string | null;
}

/** Resolved avatar presentation for an artist card or row. */
export type ArtistAvatar =
  | { readonly kind: "portrait" | "album"; readonly url: string }
  | { readonly kind: "monogram"; readonly initials: string };

/** Resolves the best avatar presentation for an artist: dedicated portrait, album art, or monogram. */
export const resolveArtistAvatar = (artist: ArtistAvatarInput): ArtistAvatar => {
  if (artist.portraitUrl !== undefined && artist.portraitUrl !== null) {
    return { kind: "portrait", url: artist.portraitUrl };
  }

  if (artist.artUrl !== null) {
    return { kind: "album", url: artist.artUrl };
  }

  return { kind: "monogram", initials: artistMonogram(artist.name) };
};

/** Artist fields needed to resolve detail hero presentation. */
export interface ArtistHeroInput {
  readonly id: string;
  readonly name: string;
  readonly artUrl: string | null;
  readonly portraitUrl?: string | null;
  readonly coverUrl?: string | null;
}

/** Resolved hero/header presentation for an artist detail view. */
export type ArtistHero =
  | { readonly kind: "banner" | "portrait" | "album"; readonly url: string }
  | { readonly kind: "none" };

/**
 * Resolves the single picture an artist detail header shows: the preferred slot (`banner` or
 * `portrait`), else the other slot, else album artwork, else `none`.
 */
export const resolveArtistHero = (
  artist: ArtistHeroInput,
  prefer: "banner" | "portrait",
): ArtistHero => {
  const banner = { kind: "banner", url: artist.coverUrl ?? null } as const;
  const portrait = { kind: "portrait", url: artist.portraitUrl ?? null } as const;
  const album = { kind: "album", url: artist.artUrl } as const;
  const slots = prefer === "banner" ? [banner, portrait] : [portrait, banner];

  for (const { kind, url } of [...slots, album]) {
    if (url !== null) return { kind, url };
  }

  return { kind: "none" };
};

/** `artist` without the images in `failed`, so its avatar and hero resolve to the next best one. */
export const withoutFailed = (
  artist: ArtistHeroInput,
  failed: ReadonlySet<string>,
): ArtistHeroInput => {
  const loadable = (url: string | null | undefined): string | null =>
    url === undefined || url === null || failed.has(url) ? null : url;

  return {
    id: artist.id,
    name: artist.name,
    artUrl: loadable(artist.artUrl),
    portraitUrl: loadable(artist.portraitUrl),
    coverUrl: loadable(artist.coverUrl),
  };
};

const SINGLE_QUOTES = /[‘’‚‛′ʼ]/gu;

const DOUBLE_QUOTES = /[“”„‟″]/gu;

const RECORD_SEPARATOR = "\u001f";

const PLACEHOLDER_ARTISTS: ReadonlySet<string> = new Set([
  "unknown artist",
  "various artists",
  "va",
  "various",
  "compilation",
  "soundtrack",
]);

/**
 * Normalizes an artist, album, or track name for deterministic remote artwork lookup keys:
 * NFKC, quotes straightened, accent- and case-folded, separators removed, whitespace collapsed.
 */
export const normalizeArtistLookupName = (name: string): string =>
  foldSearchText(
    name.normalize("NFKC").replaceAll(SINGLE_QUOTES, "'").replaceAll(DOUBLE_QUOTES, '"'),
  )
    .replaceAll("|", " ")
    .replaceAll(RECORD_SEPARATOR, " ")
    .replaceAll(/\s+/gu, " ")
    .trim();

/**
 * Whether an artist name is eligible for remote artwork lookup. Rejects blank strings and
 * generic placeholder names such as "Unknown Artist" and "Various Artists".
 */
export const canLookUpArtist = (name: string): boolean => {
  const normalized = normalizeArtistLookupName(name);

  return normalized.length > 0 && !PLACEHOLDER_ARTISTS.has(normalized);
};

const joined = (titles: ReadonlyArray<string>): string =>
  [...new Set(titles.flatMap((title) => normalizeArtistLookupName(title) || []))]
    .toSorted()
    .join(RECORD_SEPARATOR);

/**
 * The key of a lookup of an artist by the given albums and tracks. Titles in another order, in
 * another case, or listed twice make the same key.
 */
export const artistLookupKeyOf = (
  name: string,
  albums: ReadonlyArray<string>,
  tracks: ReadonlyArray<string>,
): string => ["v1", normalizeArtistLookupName(name), joined(albums), joined(tracks)].join("|");
