import type { OwnDetail, PhotoDetail } from "@lar-media/photos-core/details";
import { PhotoId } from "@lar-media/photos-core/photo-id";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import { answerTo, knownOf, targetOf } from "./target";

const VaultId = Schema.String.pipe(Schema.brand("Id<photoVaults>"));

/** What the server tells of a Live Photo of the person's own. */
const ownOf = (id: string): OwnDetail => ({
  id: PhotoId.make(id),
  version: "v1",
  inVault: false,
  takenAt: 0,
  tie: id,
  kind: "image",
  width: 4032,
  height: 3024,
  durationMs: null,
  live: true,
  clip: {
    id: PhotoId.make(`${id}-clip`),
    version: "v1",
    name: `${id}.MOV`,
    bytes: 200,
    durationMs: 2900,
    seals: { play: "copy", original: "own" },
  },
  blur: null,
  state: "ready",
  seals: { thumb: "t", preview: "p", play: null, original: "own" },
  favorite: false,
  seenIn: "place",
  inAlbum: false,
  shelf: "timeline",
  goesAt: null,
  name: `${id}.HEIC`,
  bytes: 300,
  takenOffset: null,
  takenFrom: "exif",
  camera: null,
  position: null,
  place: { kind: "vault", id: VaultId.make("v") },
});

/** The same photo in someone's album, which lends it to be seen. */
const lentOf = (id: string): PhotoDetail => {
  const own = ownOf(id);

  return {
    ...own,
    clip: null,
    seals: { ...own.seals, original: null },
    seenIn: "album",
    addedBy: null,
  };
};

const sea = knownOf("sea", ownOf("sea"));

describe("what Share, Save, and Details are for", () => {
  it("is the photo in the middle, with its own files: both of a Live Photo", () => {
    const target = targetOf("sea", sea, null);

    expect(target).toMatchObject({ photo: "sea", isGone: false, maySend: true });

    expect(target.parcel).toMatchObject({
      photo: { file: { photoId: "sea", rendition: "original" }, name: "sea.HEIC", bytes: 300 },
      clip: {
        file: { photoId: "sea-clip", rendition: "original" },
        name: "sea.MOV",
        bytes: 200,
      },
      isVideo: false,
    });
  });

  it("is the next photo once that is in the middle, with nothing of the last one", () => {
    expect(targetOf("hill", sea, null)).toEqual({
      photo: "hill",
      detail: null,
      files: null,
      parcel: null,
      isGone: false,
      maySend: true,
    });
  });

  it("takes no answer of the server for that of another photo", () => {
    expect(knownOf("hill", ownOf("sea"))).toEqual({ photo: "hill", detail: null, files: null });
    expect(sea.detail?.id).toBe("sea");
  });

  it("sends no photo that is only lent, or whose own file the server does not offer", () => {
    const own = ownOf("sea");

    for (const detail of [lentOf("sea"), { ...own, seals: { ...own.seals, original: null } }]) {
      expect(targetOf("sea", knownOf("sea", detail), null)).toMatchObject({
        parcel: null,
        maySend: false,
      });
    }
  });

  it("sends a video as one, and a Live Photo without its clip's own file as a photo", () => {
    const own = ownOf("sea");
    const video = knownOf("sea", { ...own, kind: "video", live: false, clip: null });

    expect(targetOf("sea", video, null).parcel).toMatchObject({ clip: null, isVideo: true });

    const clip =
      own.clip === null ? null : { ...own.clip, seals: { play: "copy", original: null } };

    const still = targetOf("sea", knownOf("sea", { ...own, clip }), null);

    expect(still.parcel).toMatchObject({ photo: { name: "sea.HEIC" }, clip: null });
  });

  it("sends nothing of a photo that is gone, and the one beside it as ever", () => {
    for (const known of [sea, knownOf("sea", null)]) {
      expect(targetOf("sea", known, "sea")).toMatchObject({ isGone: true, maySend: false });
    }

    expect(targetOf("sea", sea, "hill")).toMatchObject({ isGone: false, maySend: true });
  });
});

describe("a press on Share or Save", () => {
  const asked = { photo: "sea", purpose: "share" } as const;

  it("sends the photo it was for, once the server has told of its files", () => {
    const known = targetOf("sea", sea, null);

    expect(answerTo(asked, targetOf("sea", knownOf("sea", null), null))).toBe("later");
    expect(answerTo(asked, known)).toBe(known.parcel);
  });

  it("never sends the next photo, nor any once the viewer closes", () => {
    const hill = knownOf("hill", ownOf("hill"));

    for (const known of [hill, knownOf("hill", null)]) {
      expect(answerTo(asked, targetOf("hill", known, null))).toBe("never");
    }

    expect(answerTo(asked, null)).toBe("never");
  });

  it("waits for no file of a photo that is gone or only lent", () => {
    expect(answerTo(asked, targetOf("sea", knownOf("sea", null), "sea"))).toBe("never");
    expect(answerTo(asked, targetOf("sea", knownOf("sea", lentOf("sea")), null))).toBe("never");
  });
});
