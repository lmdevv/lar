/**
 * Local artist-folder artwork discovery during music library scans. Matches dedicated artist
 * portraits (`artist.*`, `portrait.*`) and widescreen cover banners (`banner.*`, `backdrop.*`,
 * `fanart.*`) while guarding against attaching sidecars from root folders, compilation folders,
 * multi-artist genre folders, or unrelated album folders.
 */
import { createHash } from "node:crypto";
import { basename, dirname } from "node:path";

import {
  type ArtistArtworkSlot,
  canLookUpArtist,
  normalizeArtistLookupName,
} from "@lar-media/contracts/artist-artwork";
import { creditKey, creditParts } from "@lar-media/contracts/artist-credits";

import { DISC_FOLDER } from "./folder-art.ts";
import type { WalkedFile } from "./music-files.ts";

const ART = /^(artist|portrait|banner|backdrop|fanart)\.(jpe?g|png|webp)$/iu;

/** Each slot's file names, best first. */
const NAMES = {
  portrait: ["artist", "portrait"],
  cover: ["banner", "backdrop", "fanart"],
} as const satisfies Record<ArtistArtworkSlot, ReadonlyArray<string>>;

/** Folders that hold many artists, besides the names no artist has (`canLookUpArtist`). */
const SHARED_FOLDERS: ReadonlySet<string> = new Set(["compilations", "soundtracks", "ost", "misc"]);

const ARTIST_KEY_MAX = 512;

const SIDECAR_KEY_MAX = 384;

const HASHED = 1 + 64;

const DANGLING = /[\uD800-\uDBFF]$/u;

const uniqueWithin = (text: string, max: number): string => {
  if (text.length <= max) return text;

  const kept = text.slice(0, max - HASHED);
  const lead = DANGLING.test(kept) ? kept.slice(0, -1) : kept;

  return `${lead}#${createHash("sha256").update(text).digest("hex")}`;
};

/** Stored artist key as Convex keeps it (`keyOf` in `music/fit.ts`). */
export const storedArtistKey = (name: string): string =>
  uniqueWithin(name.trim().toLowerCase(), ARTIST_KEY_MAX);

/** Stored sidecar fingerprint as Convex keeps it (`artistSidecarKeyWithin` in `music/fit.ts`). */
export const storedArtistSidecarKey = (key: string): string => uniqueWithin(key, SIDECAR_KEY_MAX);

/** True when `name` is a local artist portrait or widescreen cover sidecar filename. */
export const isArtistFolderArt = (name: string): boolean => ART.test(name);

/** Identifies one version of an artist sidecar file, `relativePath:size:mtime`. */
export const artistSidecarKey = (file: WalkedFile): string =>
  `${file.relativePath}:${file.size}:${Math.trunc(file.mtimeMs)}`;

const rankIn = (slot: ArtistArtworkSlot, file: WalkedFile): number => {
  const stem = ART.exec(basename(file.relativePath))?.[1]?.toLowerCase();

  return NAMES[slot].findIndex((name) => name === stem);
};

const compareStrings = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

/** A scanned or known audio file inside one library root, with its primary artist credit. */
export interface ArtistFolderTrack {
  readonly relativePath: string;
  readonly primaryArtist: string;
  readonly albumArtists?: ReadonlyArray<string> | undefined;
}

/** A sidecar chosen for an artist. */
export interface ArtistSidecar extends WalkedFile {
  /** Whether its folder is named after the artist, which wins over one that is not. */
  readonly nameMatched: boolean;
}

/** Unambiguously resolved portrait and/or cover sidecars for one artist. */
export type ArtistFolderSidecars = Readonly<Record<ArtistArtworkSlot, ArtistSidecar | undefined>>;

const isBlockedFolder = (dir: string): boolean => {
  const name = basename(dir);

  return (
    dir === "." ||
    DISC_FOLDER.test(name) ||
    !canLookUpArtist(name) ||
    SHARED_FOLDERS.has(normalizeArtistLookupName(name))
  );
};

/**
 * The names a song's credit may start with, since "Tyler, The Creator" holds a separator itself.
 * Album artists listed one by one are artists of their own, so their joint name is none.
 */
const leadingKeys = ({
  primaryArtist,
  albumArtists = [],
}: ArtistFolderTrack): ReadonlyArray<string> =>
  albumArtists.length > 1
    ? albumArtists.slice(0, 1).map(creditKey)
    : creditParts(primaryArtist).map(({ end }) => creditKey(primaryArtist.slice(0, end)));

const isDirectOrDiscChild = (dir: string, trackPath: string): boolean => {
  const parent = dirname(trackPath);

  if (parent === dir) return true;

  return dirname(parent) === dir && DISC_FOLDER.test(basename(parent));
};

const only = (keys: ReadonlyArray<string | undefined>): string | undefined =>
  keys.every((key) => key === keys[0]) ? keys[0] : undefined;

const resolveFolderArtist = (
  dir: string,
  tracksInDir: ReadonlyArray<ArtistFolderTrack>,
): { readonly artistKey: string; readonly nameMatched: boolean } | null => {
  if (!tracksInDir.every((track) => canLookUpArtist(track.primaryArtist))) return null;

  const isFolderName = (key: string): boolean =>
    normalizeArtistLookupName(key) === normalizeArtistLookupName(basename(dir));

  const listed = tracksInDir.every(({ albumArtists = [] }) => albumArtists.length > 1);

  const primary = listed
    ? undefined
    : only(tracksInDir.map((track) => creditKey(track.primaryArtist)));

  const artistKey =
    primary ?? only(tracksInDir.map((track) => leadingKeys(track).find(isFolderName)));

  if (artistKey === undefined) return null;

  if (isFolderName(artistKey)) return { artistKey, nameMatched: true };

  const isAlbumFolder = tracksInDir.some((track) => isDirectOrDiscChild(dir, track.relativePath));

  return primary === undefined || isAlbumFolder ? null : { artistKey, nameMatched: false };
};

const bestIn = (
  slot: ArtistArtworkSlot,
  sidecars: ReadonlyArray<ArtistSidecar>,
): ArtistSidecar | undefined =>
  sidecars
    .filter((file) => rankIn(slot, file) !== -1)
    .toSorted(
      (left, right) =>
        Number(right.nameMatched) - Number(left.nameMatched) ||
        compareStrings(dirname(left.relativePath), dirname(right.relativePath)) ||
        rankIn(slot, left) - rankIn(slot, right) ||
        compareStrings(left.relativePath, right.relativePath),
    )[0];

/**
 * Resolves unambiguous local artist portrait and cover sidecars per normalized artist key
 * (`trim().toLowerCase()`). Rejects library roots, generic/compilation/disc folders, multi-artist
 * folders, and album folders whose tracks sit directly inside them without matching the folder
 * name.
 */
export const resolveArtistFolderSidecars = (
  tracks: ReadonlyArray<ArtistFolderTrack>,
  artFiles: ReadonlyArray<WalkedFile>,
): ReadonlyMap<string, ArtistFolderSidecars> => {
  const byFolder = Map.groupBy(artFiles, (file) => dirname(file.relativePath));
  const tracksIn = new Map<string, Array<ArtistFolderTrack>>();

  for (const track of tracks) {
    for (let dir = dirname(track.relativePath); dir !== "."; dir = dirname(dir)) {
      if (!byFolder.has(dir)) continue;

      const inside = tracksIn.get(dir) ?? [];

      inside.push(track);
      tracksIn.set(dir, inside);
    }
  }

  const found = new Map<string, Array<ArtistSidecar>>();

  for (const [dir, files] of byFolder) {
    const resolved = isBlockedFolder(dir)
      ? null
      : resolveFolderArtist(dir, tracksIn.get(dir) ?? []);

    if (resolved === null) continue;

    const { artistKey, nameMatched } = resolved;
    const sidecars = found.get(artistKey) ?? [];

    for (const file of files) sidecars.push({ ...file, nameMatched });

    found.set(artistKey, sidecars);
  }

  return new Map(
    [...found].map(([artistKey, sidecars]) => [
      artistKey,
      { portrait: bestIn("portrait", sidecars), cover: bestIn("cover", sidecars) },
    ]),
  );
};
