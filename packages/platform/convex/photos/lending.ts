import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import type { Position } from "../core/lib/merged";
import { grantOn, levelOn } from "../core/permissions/grants";
import type { Reach } from "../core/permissions/grants";
import { can, isActiveHouseholdPerson, resourceOf } from "../core/permissions/policy";
import { views } from "./access";
import type { Places } from "./access";
import { onShow } from "./life";
import { entryOf } from "./write";

/**
 * How a person sees a photo: in its `place`, their own vault or a library they may view, or only
 * because an `album` lends it to them.
 */
export type Sight = "place" | "album";

/** A photo, and how the person it is shown to sees it. */
export interface Seen {
  readonly photo: Doc<"photos">;
  readonly sight: Sight;
}

type Entry = Doc<"photoAlbumItems">;

/**
 * The most entries one call looks at for photos the caller sees. Each costs its photo, at most two
 * index ranges for whoever added it, and what deciding a library not met before costs.
 */
export const LOOKS_MAX = 1000;

/** What one call knows of the albums it reads, each place, person, and grant read once. */
export interface Lending {
  /**
   * How a caller who sees the entry's album sees `photo`, the entry's; null when they do not.
   * This is the one rule for every photo of an album (ADR 0032): its lists, cover, a photo's
   * details, and the picture route all ask it.
   *
   * - The photo is on its place's timeline or in the archive.
   * - A library's photo needs the caller's own access to that library.
   * - A vault's photo is lent by the person whose vault it is, and only while they are the one who
   *   added it, their account is active, and they still own the album or may edit it. That holds
   *   for what they see of it themselves, so they see what the others do.
   */
  readonly sight: (entry: Entry, photo: Doc<"photos"> | null) => Promise<Sight | null>;
  /** The entry `photo` is lent by in an album the caller sees; null when it is not lent there. */
  readonly lentIn: (albumId: Id<"photoAlbums">, photo: Doc<"photos">) => Promise<Entry | null>;
  /** Whether an album the caller sees shows them `photo`, lent or in its place. */
  readonly showsIn: (albumId: Id<"photoAlbums">, photo: Doc<"photos">) => Promise<boolean>;
}

/** The `Lending` of one call, with the call's `places`. */
export const lendingFor = (db: DatabaseReader, reach: Reach, places: Places): Lending => {
  const caller = reach.principal;
  const lenders = new Map<string, Promise<boolean>>();
  const albums = new Map<Id<"photoAlbums">, Promise<boolean>>();

  const mayLend = async (albumId: Id<"photoAlbums">, userId: Id<"users">): Promise<boolean> => {
    const [person, held] = await Promise.all([
      db.get(userId),
      grantOn(db, { type: "photoAlbum", id: albumId }, userId),
    ]);

    return isActiveHouseholdPerson(person) && (held?.level === "manage" || held?.level === "edit");
  };

  const lends = ({ albumId, addedBy }: Entry): Promise<boolean> => {
    const key = `${albumId}|${addedBy}`;
    const found = lenders.get(key) ?? mayLend(albumId, addedBy);

    lenders.set(key, found);

    return found;
  };

  const seesAlbum = (albumId: Id<"photoAlbums">): Promise<boolean> => {
    const decide = async (): Promise<boolean> => {
      const album = await db.get(albumId);

      if (album === null) return false;

      const level = await levelOn(db, reach, { type: "photoAlbum", id: albumId });

      return can(caller, "view", resourceOf("photoAlbum", album, level)).allowed;
    };

    const found = albums.get(albumId) ?? decide();

    albums.set(albumId, found);

    return found;
  };

  const sight: Lending["sight"] = async (entry, photo) => {
    if (photo === null || !onShow(photo)) return null;

    const place = await places(photo.place);

    if (place === null) return null;

    if (place.kind === "library") return views(caller, place) ? "place" : null;

    if (place.doc.ownerId !== entry.addedBy || !(await lends(entry))) return null;

    return views(caller, place) ? "place" : "album";
  };

  /** A photo's entry in an album the caller sees, and how it shows them the photo; or null. */
  const shownIn = async (
    albumId: Id<"photoAlbums">,
    photo: Doc<"photos">,
    by?: Sight,
  ): Promise<Entry | null> => {
    const entry = await entryOf(db, albumId, photo._id);
    const seen = entry === null ? null : await sight(entry, photo);

    // The album's grants, the most to read, come last.
    return seen !== null && (by === undefined || by === seen) && (await seesAlbum(albumId))
      ? entry
      : null;
  };

  return {
    sight,
    lentIn: (albumId, photo) => shownIn(albumId, photo, "album"),
    showsIn: async (albumId, photo) => (await shownIn(albumId, photo)) !== null,
  };
};

/** What a page of an album lies between: after one position, and up to another when it is given. */
interface Stretch {
  readonly after: Position<number> | null;
  readonly through: Position<number> | null;
}

/**
 * An album's entries by date, oldest first, strictly after `after`: one or two index ranges. They end
 * at the date of `through`, whose own entries may come after it.
 */
async function* entriesIn(
  db: DatabaseReader,
  albumId: Id<"photoAlbums">,
  { after, through }: Stretch,
): AsyncGenerator<Entry> {
  if (after !== null) {
    yield* db
      .query("photoAlbumItems")
      .withIndex("by_album_taken", (q) =>
        q.eq("albumId", albumId).eq("takenAt", after.key).gt("tie", after.tie),
      );
  }

  yield* db.query("photoAlbumItems").withIndex("by_album_taken", (q) =>
    q
      .eq("albumId", albumId)
      .gt("takenAt", after?.key ?? -Infinity)
      .lte("takenAt", through?.key ?? Infinity),
  );
}

/** What a page of an album holds. */
export interface Shown {
  readonly photos: ReadonlyArray<Seen>;
  /** Whether the caller sees no photo after them: up to the page's end cursor, or at all. */
  readonly complete: boolean;
  /** Where the next page goes on: after the last photo shown, or the last looked at when none is. */
  readonly last: Position<number> | null;
}

/**
 * Up to `rows` photos of an album that the caller sees, after `after` and up to `through` when it is
 * given. It reads past the photos they do not see, looks for one more than the page holds, and ends
 * at the last it shows, so a full page tells a viewer nothing of photos they do not see. Looking at
 * `LOOKS_MAX` entries cuts a page short, and only one that shows nothing then ends at the date of an
 * entry they cannot see.
 */
export const photosShown = async (
  db: DatabaseReader,
  lending: Lending,
  albumId: Id<"photoAlbums">,
  { after, through, rows }: Stretch & { readonly rows: number },
): Promise<Shown> => {
  const photos: Array<Seen> = [];
  let last = after;
  let looked = after;
  let looks = 0;

  for await (const entry of entriesIn(db, albumId, { after, through })) {
    // The ranges end at the date of `through`, so only an entry of that date can be past it.
    if (entry.takenAt === through?.key && entry.tie > through.tie) break;

    if (looks === LOOKS_MAX) {
      return { photos, complete: false, last: photos.length === 0 ? looked : last };
    }

    looks += 1;
    looked = { key: entry.takenAt, tie: entry.tie };

    const photo = await db.get(entry.photoId);

    const sight = await lending.sight(entry, photo);

    if (photo === null || sight === null) continue;

    if (photos.length === rows) return { photos, complete: false, last };

    photos.push({ photo, sight });
    last = looked;
  }

  return { photos, complete: true, last };
};

/**
 * How long before an album's newest photo each step of the search for its cover goes back to: a
 * second, then 30 times further each time, to 281 days, and then to the first photo.
 */
export const COVER_STEPS_MS = [...[0, 1, 2, 3, 4, 5].map((n) => 1000 * 30 ** n), Infinity];

/**
 * An album's entries, newest first, in up to seven index ranges. Convex's SQLite reads all of a range
 * whatever is taken of it, about 55 ms for 10,000 entries on the dev stack, so each reaches back
 * further than the one before. The first has no end, so every entry is found wherever `newest` is.
 */
async function* newestFirst(
  db: DatabaseReader,
  albumId: Id<"photoAlbums">,
  newest: number,
): AsyncGenerator<Entry> {
  let before = Infinity;

  for (const step of COVER_STEPS_MS) {
    const end = before;
    const start = newest - step;

    yield* db
      .query("photoAlbumItems")
      .withIndex("by_album_taken", (q) =>
        q.eq("albumId", albumId).gte("takenAt", start).lt("takenAt", end),
      )
      .order("desc");

    before = start;
  }
}

/** The newest photo of an album that the caller sees, among its newest `looks`, or null. */
export const newestShown = async (
  db: DatabaseReader,
  lending: Lending,
  { albumId, newest }: Pick<Doc<"photoAlbumDetails">, "albumId" | "newest">,
  looks: number,
): Promise<Seen | null> => {
  if (newest === null) return null;

  let looked = 0;

  for await (const entry of newestFirst(db, albumId, newest)) {
    if (looked === looks) return null;

    looked += 1;

    const photo = await db.get(entry.photoId);

    const sight = await lending.sight(entry, photo);

    if (photo !== null && sight !== null) return { photo, sight };
  }

  return null;
};
