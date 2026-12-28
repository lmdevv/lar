import type { Level } from "../../commands/access";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import { fail } from "../core/lib/errors";
import { levelOn, reachOf } from "../core/permissions/grants";
import type { Reach } from "../core/permissions/grants";
import { walkLibraries } from "../core/permissions/libraries";
import { can, contentNeeds, itemOf, resourceOf } from "../core/permissions/policy";
import type { ContentAction, ContentFacts, Decision, Principal } from "../core/permissions/policy";
import { libraryCheck, plus, readsOf } from "../movies/reads";
import type { ReadBudget } from "../movies/reads";
import type { PhotoFields } from "./life";
import { vaultOf } from "./write";
import type { PlaceId } from "./write";

/**
 * The most places one call lists or changes photos in. A place costs a page two index ranges and
 * the month list up to one row for every month since 1900, so 16 stay within Convex's 32,000
 * documents a call (ADR 0013). A person who sees more picks one.
 */
export const PLACES_MAX = 16;

/** The share of a call's read budget that finding the caller's photo libraries may spend. */
const WALK_SHARE = 0.25;

/** The most photos one command changes. */
const BATCH_MAX = 200;

const NO_PHOTO = "No such photo";

/** No restriction hides a photo by what it shows; the allowed-libraries list still applies. */
const PHOTO_FACTS: ContentFacts = { domain: "photos" };

/**
 * A photo's vault or library, at the level the caller's grants give them on it. A vault gives its
 * owner alone a level, whatever grants it has.
 */
export type Place =
  | {
      readonly kind: "vault";
      readonly doc: Doc<"photoVaults">;
      readonly level: Level | null;
    }
  | { readonly kind: "library"; readonly doc: Doc<"libraries">; readonly level: Level | null };

/** Decides `action` on the photos of `place`, which have no grants of their own. */
const decide = (caller: Principal, action: ContentAction, place: Place): Decision =>
  can(
    caller,
    action,
    place.kind === "vault"
      ? resourceOf("photoVault", place.doc, place.level)
      : itemOf(place.doc, place.level, PHOTO_FACTS),
  );

/** A place by its id, or null when it is gone or is a library of another domain. */
const loadPlace = async (
  db: DatabaseReader,
  reach: Reach,
  placeId: PlaceId,
): Promise<Place | null> => {
  const libraryId = db.normalizeId("libraries", placeId);

  if (libraryId !== null) {
    const doc = await db.get(libraryId);

    return doc === null || doc.kind !== "photos"
      ? null
      : {
          kind: "library",
          doc,
          level: await levelOn(db, reach, { type: "library", id: doc._id }),
        };
  }

  const vaultId = db.normalizeId("photoVaults", placeId);
  const doc = vaultId === null ? null : await db.get(vaultId);

  return doc === null
    ? null
    : {
        kind: "vault",
        doc,
        level:
          doc.ownerId === reach.principal.userId
            ? await levelOn(db, reach, { type: "photoVault", id: doc._id })
            : null,
      };
};

/** A place by its id, read with its grants once per call. */
export type Places = (placeId: PlaceId) => Promise<Place | null>;

/** The `Places` of one call. */
export const placesOf = (db: DatabaseReader, reach: Reach): Places => {
  const known = new Map<PlaceId, Promise<Place | null>>();

  return (placeId) => {
    const found = known.get(placeId) ?? loadPlace(db, reach, placeId);

    known.set(placeId, found);

    return found;
  };
};

/** Whether the caller may view the photos of a place. */
export const views = (caller: Principal, place: Place | null): place is Place =>
  place !== null && decide(caller, "view", place).allowed;

const refuse = (caller: Principal, action: ContentAction, place: Place | null): Place => {
  const decision = place === null ? null : decide(caller, action, place);

  if (place === null || decision === null) return fail("not_found", NO_PHOTO);

  if (decision.allowed) return place;

  if (decision.refusal === "hidden") return fail("not_found", NO_PHOTO);

  const needs = contentNeeds(action, "photos");

  return fail(
    "forbidden",
    decision.because === "scope"
      ? `This session lacks the ${needs.scope} scope`
      : `This needs ${needs.level} access, and you have ${place.level ?? "none"}`,
  );
};

/** A photo the caller may act on, and its place. */
export interface OpenPhoto {
  readonly photo: ShownPhoto;
  readonly place: Place;
}

/** A photo that is one to a person: not being deleted, and not the clip of another. */
export type ShownPhoto = Exclude<Doc<"photos">, { readonly shelf: "purging" | "clip" }>;

/** The photo and its place, when `caller` may do `action` to it; refuses as `requirePhoto` does. */
const opened = (
  caller: Principal,
  action: ContentAction,
  photo: Doc<"photos"> | null,
  place: Place | null,
): OpenPhoto =>
  photo === null || photo.shelf === "purging" || photo.shelf === "clip"
    ? fail("not_found", NO_PHOTO)
    : { photo, place: refuse(caller, action, place) };

/**
 * Loads a photo and decides `action` on it at its place's level for `caller`, through `can()`. A
 * photo that is gone, one being deleted, the clip of another, and one the caller may not see all fail
 * `not_found` alike; one they see but may not act on fails `forbidden`. Reads the photo, its place,
 * the caller's reach, and the place's grants.
 */
export const requirePhoto = async (
  db: DatabaseReader,
  caller: Principal,
  action: ContentAction,
  photoId: Id<"photos">,
): Promise<OpenPhoto> => {
  const photo = await db.get(photoId);

  const place = photo === null ? null : await loadPlace(db, await reachOf(db, caller), photo.place);

  return opened(caller, action, photo, place);
};

/** `ids`, when they are 1 to 200 different photos, as every command on a selection takes. */
export const selection = (ids: ReadonlyArray<Id<"photos">>): ReadonlyArray<Id<"photos">> =>
  ids.length === 0 || ids.length > BATCH_MAX || new Set(ids).size !== ids.length
    ? fail("invalid_args", `Choose 1 to ${BATCH_MAX} different photos`)
    : ids;

/**
 * `requirePhoto` for each photo of a selection, reading each place and its grants once: every photo
 * or, when one is refused, none.
 *
 * The photos are decided in the order they were given, and the first refusal ends it. A photo that
 * is gone and one the caller may not see end it at the same point with the same answer, so only
 * places they may view count towards `PLACES_MAX`, and the limit never tells them a photo exists.
 * One place past the limit settles the call either way, so no more are read.
 */
export const requirePhotos = async (
  db: DatabaseReader,
  caller: Principal,
  action: ContentAction,
  ids: ReadonlyArray<Id<"photos">>,
): Promise<ReadonlyArray<OpenPhoto>> => {
  const loaded = await Promise.all(selection(ids).map(async (id) => db.get(id)));
  const reach = await reachOf(db, caller);

  const named = [...new Set(loaded.flatMap((photo) => (photo === null ? [] : [photo.place])))];

  const places = new Map(
    await Promise.all(
      named
        .slice(0, PLACES_MAX + 1)
        .map(async (id) => [id, await loadPlace(db, reach, id)] as const),
    ),
  );

  const viewed = new Set<PlaceId>();

  return loaded.map((photo) => {
    const open = opened(
      caller,
      action,
      photo,
      photo === null ? null : (places.get(photo.place) ?? null),
    );

    viewed.add(open.photo.place);

    return viewed.size > PLACES_MAX
      ? fail("invalid_args", `Choose photos from at most ${PLACES_MAX} places at once`)
      : open;
  });
};

/** The caller's own vault, when they may do `action` to its photos; null when not, or for none. */
export const ownVault = async (
  db: DatabaseReader,
  caller: Principal,
  action: ContentAction,
): Promise<Doc<"photoVaults"> | null> => {
  const vault = await vaultOf(db, caller.userId);
  const place = vault === null ? null : await loadPlace(db, await reachOf(db, caller), vault._id);

  return place?.kind === "vault" && decide(caller, action, place).allowed ? place.doc : null;
};

/** The shelves a person browses. */
export type BrowsedShelf = Extract<PhotoFields["shelf"], "timeline" | "archive" | "trash">;

/** What finding a person's vault reads: its row, and what deciding any place reads. */
const vaultCheck = (reach: Reach) => plus(readsOf(1, 1), libraryCheck(reach));

/**
 * The places whose `shelf` the caller lists: `placeId` alone, when they may view it, or else their
 * vault and every photo library they see. Only a vault has an archive or a trash, so those lists
 * leave libraries out. Fails `invalid_args` when there are more than `PLACES_MAX`, and, saying so,
 * when the caller sees too many libraries of every kind to look through in one call. A place that
 * is gone or that they may not view fails `not_found`.
 */
export const listedPlaces = async (
  db: DatabaseReader,
  reach: Reach,
  budget: ReadBudget,
  shelf: BrowsedShelf,
  placeId: PlaceId | undefined,
): Promise<ReadonlyArray<PlaceId>> => {
  const caller = reach.principal;

  budget.take(vaultCheck(reach));

  if (placeId !== undefined) {
    return views(caller, await loadPlace(db, reach, placeId))
      ? [placeId]
      : fail("not_found", "No such vault or photo library");
  }

  const vault = await vaultOf(db, caller.userId);
  const own = vault === null ? null : await loadPlace(db, reach, vault._id);
  const vaults = views(caller, own) ? [own.doc._id] : [];

  if (shelf !== "timeline") return vaults;

  const walked = await walkLibraries(db, reach, "photos", budget.part(WALK_SHARE));
  const places = [...vaults, ...walked.gates.map((gate) => gate.library._id)];

  if (places.length > PLACES_MAX) {
    return fail(
      "invalid_args",
      `You see more than ${PLACES_MAX} vaults and photo libraries, so name one to list`,
    );
  }

  return walked.complete
    ? places
    : fail(
        "invalid_args",
        "You see too many libraries to look through for photos at once, so name one to list",
      );
};
