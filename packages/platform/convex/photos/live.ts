import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import { isVaultPhoto, onShow } from "./life";
import type { PhotoFields } from "./life";

/**
 * Which files are Live Photos (ADR 0032). An iPhone writes one id into both files of one: a still, and
 * a clip of about three seconds. The still is the photo and names its clip, which is on a shelf that
 * nothing lists. Each file keeps a row, a job, and an original of its own.
 *
 * One id can be on more than two files, as a library can hold a full-size photo and a smaller shared
 * copy under it, each with a clip. So the files of one place with one id are paired up by size,
 * whatever order they came or were read in: the largest still with the largest clip, the next with
 * the next. A still that is left over is an ordinary photo and a clip that is left over an ordinary
 * video. Where a photo is, also in the trash, has no say, so a shot keeps its own clip wherever a
 * person puts it. This only reads; `movePhotos` asks it after each change and writes what it says in
 * the same transaction, so no clip is ever hidden without a photo that shows it.
 */

/**
 * The files of one id, of each kind, that one change pairs up in a place, which bounds what it
 * reads. More that are read later stay ordinary photos and videos. Two that are joined, and are past
 * these since others came before them by name, stay so until either of them changes.
 */
const PAIRED_MAX = 16;

type Photo = Doc<"photos">;

type PhotoId = Id<"photos">;

const isThere = ({ shelf }: Pick<PhotoFields, "shelf">): boolean =>
  shelf !== "missing" && shelf !== "purging";

/** All that a photo's part in a Live Photo depends on, as text; null for one that has none. */
const standingOf = (photo: PhotoFields | null): string | null =>
  photo === null || photo.liveId === null || !isThere(photo)
    ? null
    : JSON.stringify([
        photo.liveId,
        photo.kind,
        photo.name,
        photo.source,
        photo.width,
        photo.height,
        photo.shelf === "clip",
        photo.clip,
      ]);

/** A photo as it was before a change and is after it, null for not there. */
export interface Change {
  readonly id: PhotoId;
  readonly before: Photo | null;
  readonly after: PhotoFields | null;
}

/** Whether a place holds a photo now, or is to delete it. */
export type Holds = (photo: Pick<PhotoFields, "source">) => boolean;

/** Which photos a place holds. */
export type HeldIn = (place: Photo["place"]) => Promise<Holds>;

/** The photo that names a video as its clip: one index range. */
const namingOf = (db: DatabaseReader, clipId: PhotoId): Promise<Photo | null> =>
  db
    .query("photos")
    .withIndex("by_clip", (q) => q.eq("clip", clipId))
    .unique();

/** The photo that shows a file: the one whose clip it is, or itself. One index range for a clip. */
export const shownBy = async (db: DatabaseReader, photo: Photo): Promise<Photo> => {
  if (photo.shelf !== "clip") return photo;

  const naming = await namingOf(db, photo._id);

  if (naming === null) throw new Error(`No photo names the clip ${photo._id}`);

  return naming;
};

/** The files that share an id in one place. */
type Group = Pick<Photo, "place"> & { readonly liveId: string };

const pixelsOf = ({ width, height }: Photo): number => (width ?? 0) * (height ?? 0);

/** The larger first. */
const bySize = (one: Photo, other: Photo): number => pixelsOf(other) - pixelsOf(one);

/**
 * The files of a group to pair up, the largest first: of each kind the first `PAIRED_MAX` in the
 * index's order, which is by name and then by path or hash. Files of one size stay in that order.
 */
const filesOf = async (
  db: DatabaseReader,
  { place, liveId }: Group,
  kind: Photo["kind"],
): Promise<ReadonlyArray<Photo>> => {
  const found = await db
    .query("photos")
    .withIndex("by_place_live", (q) => q.eq("place", place).eq("liveId", liveId).eq("kind", kind))
    .filter((q) => q.and(q.neq(q.field("shelf"), "missing"), q.neq(q.field("shelf"), "purging")))
    .take(PAIRED_MAX);

  return found.toSorted(bySize);
};

/** The place and id of each group that `files` are of, once each. */
const groupsOf = (files: ReadonlyArray<PhotoFields | null>): ReadonlyArray<Group> => {
  const groups = new Map<string, Group>();

  for (const file of files) {
    if (file !== null && file.liveId !== null) {
      const { place, liveId } = file;

      groups.set(`${place}|${liveId}`, { place, liveId });
    }
  }

  return [...groups.values()];
};

/**
 * The clips that go for good with `photos`, which are to be deleted. A vault's photo takes its clip
 * along, but for the one that another still of its id waits for, on the timeline or in the archive: a
 * person who deletes a duplicate keeps the shot whole. Of more than are waited for the largest stay.
 * A library's clip stays while its own file is in a folder of the library.
 */
export const clipsWith = async (
  db: DatabaseReader,
  photos: ReadonlyArray<Photo>,
): Promise<ReadonlyArray<Photo>> => {
  const going = new Set(photos.map(({ _id }) => _id));

  const found = await Promise.all(
    photos.map(async (photo) =>
      photo.clip === null || !isVaultPhoto(photo) || going.has(photo.clip)
        ? null
        : db.get(photo.clip),
    ),
  );

  const clips = found.flatMap((clip) => (clip === null ? [] : [clip]));

  const waitedFor = await Promise.all(
    groupsOf(clips).map(async ({ place, liveId }) => {
      const stills = await filesOf(db, { place, liveId }, "image");

      const waiting = stills.filter((still) => still.clip === null && onShow(still));

      return clips
        .filter((clip) => clip.place === place && clip.liveId === liveId)
        .toSorted(bySize)
        .slice(0, waiting.length);
    }),
  );

  const stay = new Set(waitedFor.flat());

  return clips.filter((clip) => !stay.has(clip));
};

/** A photo that a change of others gives another part in a Live Photo, or another clip. */
export interface Joined {
  readonly photo: Photo;
  /** The clip it names from now on; null for none. */
  readonly clip: PhotoId | null;
  /**
   * What showed that clip until now: another photo, or the clip itself as a video. Null for none, or
   * a photo that is deleted.
   */
  readonly from: Photo | null;
  /** The photo that names it as its clip from now on; null for none. */
  readonly of: Photo | null;
  /** The photo that named it as its clip until now; null for none, or one that is deleted. */
  readonly was: Photo | null;
}

/**
 * What `changes`, which are written, make of the Live Photos they touch: each photo that is to name
 * another clip, or to become a clip or stop being one. Changes that touch none read nothing. Others
 * read, for each id, up to `PAIRED_MAX` files of each kind, and the photos and clips that go with them.
 *
 * A file whose folder its library let go of is joined to nothing. A purge is to delete it: it would
 * miss one that moved behind it onto the clips' shelf, and take along what a person did with a video
 * of another folder, which had handed that to its photo. One that was a clip goes to the timeline,
 * the shelf of a library that a purge walks last.
 */
export const joinedBy = async (
  db: DatabaseReader,
  changes: ReadonlyArray<Change>,
  heldIn: HeldIn,
): Promise<ReadonlyArray<Joined>> => {
  const touched = changes.filter(({ before, after }) => standingOf(before) !== standingOf(after));

  if (touched.length === 0) return [];

  // What was in a group and is not now is here too, to lose what it had.
  const known = new Map<PhotoId, Photo>();

  const load = async (ids: ReadonlyArray<PhotoId>): Promise<void> => {
    for (const photo of await Promise.all(ids.map((id) => db.get(id)))) {
      if (photo !== null) known.set(photo._id, photo);
    }
  };

  await load(touched.map(({ id }) => id));

  const clipOf = new Map<PhotoId, PhotoId>();
  const stillOf = new Map<PhotoId, Photo>();

  await Promise.all(
    groupsOf(touched.flatMap(({ before, after }) => [before, after])).map(async (group) => {
      const [holds, ...found] = await Promise.all([
        heldIn(group.place),
        filesOf(db, group, "image"),
        filesOf(db, group, "video"),
      ]);

      for (const photo of found.flat()) known.set(photo._id, photo);

      const [stills, clips] = [found[0].filter(holds), found[1].filter(holds)];

      for (const [n, still] of stills.entries()) {
        const clip = clips[n];

        if (clip === undefined) break;

        clipOf.set(still._id, clip._id);
        stillOf.set(clip._id, still);
      }
    }),
  );

  // The clips that anything here names or named.
  const clipIds = [...touched.map(({ before }) => before), ...known.values()].flatMap(
    (photo) => photo?.clip ?? [],
  );

  await load([...new Set(clipIds)].filter((id) => !known.has(id)));

  // The photos that name a clip here and are in no group read, as there are more than are paired.
  const named = new Set(
    [...known.values(), ...touched.flatMap(({ before }) => before ?? [])].map(({ clip }) => clip),
  );

  const clips = new Set([
    ...touched.flatMap(({ id, before }) => (before?.shelf === "clip" ? [id] : [])),
    ...[...known.values()].flatMap(({ _id, shelf }) => (shelf === "clip" ? [_id] : [])),
  ]);

  for (const naming of await Promise.all(
    [...clips].flatMap((id) => (named.has(id) ? [] : [namingOf(db, id)])),
  )) {
    if (naming !== null) known.set(naming._id, naming);
  }

  const photos = [...known.values()];

  const naming = new Map(
    photos.flatMap((photo) => (photo.clip === null ? [] : [[photo.clip, photo] as const])),
  );

  /** What shows a file now. */
  const showing = (id: PhotoId): Photo | null => {
    const file = known.get(id);

    return naming.get(id) ?? (file === undefined || file.shelf === "clip" ? null : file);
  };

  return photos.flatMap((photo) => {
    const clip = clipOf.get(photo._id) ?? null;
    const of = stillOf.get(photo._id) ?? null;

    if (photo.clip === clip && (photo.shelf === "clip") === (of !== null)) return [];

    return [
      {
        photo,
        clip,
        from: clip === null ? null : showing(clip),
        of,
        was: naming.get(photo._id) ?? null,
      },
    ];
  });
};
