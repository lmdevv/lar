/**
 * Compares the artist portraits and covers in a library's folders with the layers the core keeps
 * from the last scan, and stores the new and changed images. A sidecar that can't be read, or is
 * no image, never removes the layer an earlier version of it left.
 */
import { basename } from "node:path";

import { ARTIST_ARTWORK_MAX_BYTES } from "@lar-media/contracts/artist-artwork";
import type { ArtistArtworkSlot } from "@lar-media/contracts/artist-artwork";
import type {
  ArtistSidecarImage,
  ArtistSidecarSync,
  KnownArtistSidecar,
} from "@lar-media/contracts/models/music";
import { Effect, Option, Result } from "effect";

import { saveArt } from "./art-store.ts";
import { validateImage } from "./artist-artwork/image-validate.ts";
import {
  type ArtistFolderTrack,
  type ArtistSidecar,
  artistSidecarKey,
  isArtistFolderArt,
  resolveArtistFolderSidecars,
  storedArtistKey,
  storedArtistSidecarKey,
} from "./artist-folder-art.ts";
import { isAudioFile } from "./audio-format.ts";
import * as Files from "./music-files.ts";

/** Whom a song credits, which decides whose folder it is in. */
export type TrackCredits = Omit<ArtistFolderTrack, "relativePath">;

type SidecarImage = typeof ArtistSidecarImage.Type;

interface Sidecar extends ArtistSidecar {
  /** The library folder it is in. */
  readonly folder: string;
}

/** One artist's sidecars found on disk, and the fingerprints of those the core has. */
interface ArtistSlots {
  readonly found: Partial<Record<ArtistArtworkSlot, Sidecar>>;
  readonly stored: Partial<Record<ArtistArtworkSlot, string>>;
}

const SLOTS = ["portrait", "cover"] as const;

const fingerprintOf = (sidecar: Sidecar | undefined): string | undefined =>
  sidecar === undefined ? undefined : storedArtistSidecarKey(artistSidecarKey(sidecar));

const slotsByArtist = (
  walked: ReadonlyArray<{
    readonly folder: string;
    readonly files: ReadonlyArray<Files.WalkedFile>;
  }>,
  creditsOf: (path: string) => TrackCredits | undefined,
  known: ReadonlyArray<KnownArtistSidecar>,
): ReadonlyMap<string, ArtistSlots> => {
  const artists = new Map<string, ArtistSlots>();

  const slotsOf = (artist: string): ArtistSlots => {
    const key = storedArtistKey(artist);
    const slots = artists.get(key) ?? { found: {}, stored: {} };

    artists.set(key, slots);

    return slots;
  };

  for (const { artistKey, slot, sidecarKey } of known) {
    slotsOf(artistKey).stored[slot] = sidecarKey;
  }

  for (const { folder, files } of walked) {
    const artFiles = files.filter((file) => isArtistFolderArt(basename(file.relativePath)));

    if (artFiles.length === 0) continue;

    const tracks = files.flatMap(({ relativePath }): ReadonlyArray<ArtistFolderTrack> => {
      const credits = isAudioFile(relativePath)
        ? creditsOf(`${folder}/${relativePath}`)
        : undefined;

      return credits === undefined ? [] : [{ relativePath, ...credits }];
    });

    for (const [artist, sidecars] of resolveArtistFolderSidecars(tracks, artFiles)) {
      const { found } = slotsOf(artist);

      for (const slot of SLOTS) {
        const sidecar = sidecars[slot];

        // A folder named after the artist wins over one that is not, then the first library folder.
        if (
          sidecar !== undefined &&
          (!found[slot] || (sidecar.nameMatched && !found[slot].nameMatched))
        ) {
          found[slot] = { ...sidecar, folder };
        }
      }
    }
  }

  return artists;
};

/** Stores the image in `sidecar`; None, with a warning, when it can't be read or is no image. */
const saveSidecar = Effect.fnUntraced(function* (dataDir: string, sidecar: Sidecar) {
  const path = `${sidecar.folder}/${sidecar.relativePath}`;

  const ignored = (reason: string) =>
    Effect.logWarning("MusicScan.artist_sidecar_ignored").pipe(
      Effect.annotateLogs({ path, reason }),
      Effect.as(Option.none<SidecarImage>()),
    );

  if (sidecar.size > ARTIST_ARTWORK_MAX_BYTES) {
    return yield* ignored("Image exceeds the 12 MiB limit");
  }

  return yield* Effect.gen(function* () {
    const inside = yield* Files.resolveWithin(sidecar.folder, path);

    if (Option.isNone(inside)) return yield* ignored("The file is outside its library folder");

    const bytes = yield* Files.readWholeFile(inside.value);
    const valid = validateImage(bytes);

    if (Result.isFailure(valid)) return yield* ignored(valid.failure);

    const hash = yield* saveArt(dataDir, bytes);

    return Option.map(hash, (saved) => ({ hash: saved, key: artistSidecarKey(sidecar) }));
  }).pipe(Effect.catchTag("FileError", (error) => ignored(error.message)));
});

/**
 * The artists whose sidecars differ from `known`, with the images to keep, which are stored under
 * `dataDir`. An update names both slots, and one it leaves null is removed, so an artist whose
 * stored layer comes from a file that can't be used now is left out until that file is replaced
 * or removed.
 */
export const artistSidecarChanges = Effect.fn("ArtistSidecars.changes")(function* (scan: {
  readonly dataDir: string;
  readonly walked: Parameters<typeof slotsByArtist>[0];
  /** The credits of the song at an absolute path, or undefined for a file no scan has read. */
  readonly creditsOf: (path: string) => TrackCredits | undefined;
  readonly known: ReadonlyArray<KnownArtistSidecar>;
}) {
  const updates: Array<ArtistSidecarSync> = [];

  for (const [artistKey, artist] of slotsByArtist(scan.walked, scan.creditsOf, scan.known)) {
    const { found, stored } = artist;

    if (SLOTS.every((slot) => fingerprintOf(found[slot]) === stored[slot])) continue;

    const images: Record<ArtistArtworkSlot, SidecarImage | null> = { portrait: null, cover: null };
    let unusable = false;

    for (const slot of SLOTS) {
      const sidecar = found[slot];

      if (sidecar === undefined) continue;

      const image = yield* saveSidecar(scan.dataDir, sidecar);

      if (Option.isSome(image)) images[slot] = image.value;
      else if (stored[slot] !== undefined) unusable = true;
    }

    const isStored = (slot: ArtistArtworkSlot): boolean =>
      stored[slot] === (images[slot] === null ? undefined : fingerprintOf(found[slot]));

    if (!unusable && !SLOTS.every(isStored)) updates.push({ artistKey, ...images });
  }

  return updates;
});
