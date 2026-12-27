import { photoRenditions } from "@lar-media/contracts/photo-seal";
import { serverFunctions } from "@lar-media/contracts/server-functions";
import type { FunctionArgs, FunctionReturnType } from "convex/server";
import { Schema } from "effect";
import { expect } from "vitest";

import { api, internal } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { inOrder } from "../../convex/core/lib/inOrder";
import { runFunction } from "../admin";
import type { Member } from "../devices";
import type { Session } from "../probe";
import { runServer } from "../service";
import { signIn, unique } from "../sign-in";
import type { SignedIn } from "../sign-in";
import type { CoreStack } from "../stack-env";

// SAFETY: a type predicate, not checked by the compiler. A Convex id is an opaque string, and the
// stack answered these through a validator of the id's table; the backend's `v.id(...)`
// validators check each again whenever a test sends it back.
export const isPhotoId = (value: unknown): value is Id<"photos"> => Schema.is(Schema.String)(value);

// SAFETY: as `isPhotoId`, for `photoVaults` ids.
const isVaultId = (value: unknown): value is Id<"photoVaults"> => Schema.is(Schema.String)(value);

// SAFETY: as `isPhotoId`, for `libraries` ids.
const isLibraryId = (value: unknown): value is Id<"libraries"> => Schema.is(Schema.String)(value);

// SAFETY: as `isPhotoId`, for `photoAlbumItems` ids.
const isEntryId = (value: unknown): value is Id<"photoAlbumItems"> =>
  Schema.is(Schema.String)(value);

// SAFETY: as `isPhotoId`, for `photoAlbumDetails` ids.
const isDetailsId = (value: unknown): value is Id<"photoAlbumDetails"> =>
  Schema.is(Schema.String)(value);

// SAFETY: as `isPhotoId`, for `grants` ids.
const isGrantId = (value: unknown): value is Id<"grants"> => Schema.is(Schema.String)(value);

// SAFETY: as `isPhotoId`, for `users` ids.
const isUserId = (value: unknown): value is Id<"users"> => Schema.is(Schema.String)(value);

/** A photo to seed. */
export type Photo = FunctionArgs<typeof internal.photos.probe.add>["photos"][number];

/** A vault or a photo library. */
export type PlaceId = Id<"photoVaults"> | Id<"libraries">;

/** Signs in with a new API key of `owner` that holds `scopes` alone. */
export const keyFor = async (
  core: CoreStack,
  owner: Session,
  scopes: ReadonlyArray<"photos:read" | "photos:play" | "photos:edit" | "music:read">,
): Promise<SignedIn> => {
  const { key } = await owner.signedIn.client.action(api.core.auth.apiKeys.create, {
    name: `photos ${unique()}`,
    scopes: [...scopes],
  });

  return signIn(core, "apiKey", { key });
};

/** Makes the vault of `ownerId`, or finds it. */
export const makeVault = (stack: CoreStack, ownerId: Id<"users">): Promise<Id<"photoVaults">> =>
  runFunction(stack, internal.photos.probe.vault, { ownerId }, Schema.declare(isVaultId));

/** Makes an empty photo library that `manager` manages. */
export const makeLibrary = (
  stack: CoreStack,
  manager: Session,
  name: string,
): Promise<Id<"libraries">> =>
  runFunction(
    stack,
    internal.photos.probe.library,
    { managerId: manager.userId, name },
    Schema.declare(isLibraryId),
  );

const ADDED_AT_ONCE = 500;

/** Adds photos to the timeline of a place, 500 a call, and answers their ids in order. */
export const addPhotos = async (
  stack: CoreStack,
  place: PlaceId,
  photos: ReadonlyArray<Photo>,
): Promise<ReadonlyArray<Id<"photos">>> => {
  const batches = Array.from({ length: Math.ceil(photos.length / ADDED_AT_ONCE) }, (_, n) =>
    photos.slice(n * ADDED_AT_ONCE, (n + 1) * ADDED_AT_ONCE),
  );

  const added = await inOrder(batches, async (batch) =>
    runFunction(
      stack,
      internal.photos.probe.add,
      { place, photos: [...batch] },
      Schema.Array(Schema.declare(isPhotoId)),
    ),
  );

  return added.flat();
};

const Left = Schema.Struct({
  place: Schema.Boolean,
  vault: Schema.Boolean,
  photos: Schema.Boolean,
  uploads: Schema.Boolean,
  months: Schema.Boolean,
  bytes: Schema.Boolean,
  grants: Schema.Boolean,
  favorites: Schema.Boolean,
  albums: Schema.Boolean,
  entries: Schema.Boolean,
});

/** Which rows of a place, and of a person, are still there. */
export const leftOf = (
  stack: CoreStack,
  place: PlaceId,
  userId: Id<"users">,
): Promise<typeof Left.Type> =>
  runFunction(stack, internal.photos.probe.left, { place, userId }, Left);

const Tallied = Schema.Struct({
  months: Schema.Array(
    Schema.Struct({ shelf: Schema.String, month: Schema.String, count: Schema.Finite }),
  ),
  bytes: Schema.Finite,
  items: Schema.NullOr(Schema.Finite),
});

/** A place's counts and bytes as they are kept, and as its photos add up to. */
export const tallyOf = (stack: CoreStack, place: PlaceId) =>
  runFunction(
    stack,
    internal.photos.probe.tally,
    { place },
    Schema.Struct({ kept: Tallied, counted: Tallied }),
  );

/** Every file of a place, up to 1,000, with where it is and the clip it names. */
export const filesOf = (stack: CoreStack, place: PlaceId) =>
  runFunction(
    stack,
    internal.photos.probe.files,
    { place },
    Schema.Array(
      Schema.Struct({
        id: Schema.declare(isPhotoId),
        name: Schema.String,
        kind: Schema.String,
        shelf: Schema.String,
        clip: Schema.NullOr(Schema.declare(isPhotoId)),
        trashedAt: Schema.NullOr(Schema.Finite),
      }),
    ),
  );

/** Writes a photo as its file was read: with the id that joins a Live Photo, or null for none. */
export const readAs = (
  stack: CoreStack,
  photoId: Id<"photos">,
  liveId: string | null,
): Promise<null> =>
  runFunction(stack, internal.photos.probe.read, { photoId, liveId }, Schema.Null);

/** Has the file of a library's photo go missing, or be found again. */
export const flip = (stack: CoreStack, photoId: Id<"photos">): Promise<null> =>
  runFunction(stack, internal.photos.probe.flip, { photoId }, Schema.Null);

/** Deletes up to 100 photos of a place for good, as a purge does; false while rows are left. */
export const dropFrom = (
  stack: CoreStack,
  place: PlaceId,
  photoIds: ReadonlyArray<Id<"photos">>,
): Promise<boolean> =>
  runFunction(
    stack,
    internal.photos.probe.drop,
    { place, photoIds: [...photoIds] },
    Schema.Boolean,
  );

/** A place's photos on a shelf, as a purge walks them and as their index holds them. */
export const walkOf = (stack: CoreStack, place: PlaceId, count: number) =>
  runFunction(
    stack,
    internal.photos.probe.walk,
    { place, count },
    Schema.Struct({
      walked: Schema.Array(Schema.declare(isPhotoId)),
      shelved: Schema.Array(Schema.declare(isPhotoId)),
    }),
  );

/** Deletes `who`'s account as `admin`, and answers its record once the cleanup is done. */
export const removeAccount = async (admin: Member, who: Member) => {
  const { client } = admin.signedIn;

  const { deletionId } = await client.mutation(api.core.accounts.users.remove, {
    userId: who.userId,
    confirmUsername: who.person.username,
  });

  const status = () => client.query(api.core.accounts.users.deletionStatus, { deletionId });

  await expect
    .poll(async () => (await status()).stage, { timeout: 240_000, interval: 100 })
    .toBe("done");

  return status();
};

type PageArgs = FunctionArgs<typeof api.photos.timeline.page>;

/** A page of the timeline as a client reads it. */
export type TimelinePage = FunctionReturnType<typeof api.photos.timeline.page>;

/** One page of the timeline, 200 photos from the start unless `args` say otherwise. */
export const timelinePage = (
  { client }: SignedIn,
  args: Partial<Omit<PageArgs, "paginationOpts">> = {},
  paginationOpts: PageArgs["paginationOpts"] = { numItems: 200, cursor: null },
): Promise<TimelinePage> =>
  client.query(api.photos.timeline.page, { shelf: "timeline", ...args, paginationOpts });

/** The photos of a page of the timeline, the favorites, or an album. */
export const idsOf = (page: {
  readonly page: ReadonlyArray<Pick<TimelinePage["page"][number], "id">>;
}): ReadonlyArray<Id<"photos">> => page.page.map((photo) => photo.id);

/** The version the seam gives every photo it adds. */
export const SEEDED = "seeded";

/** A photo's file as the media server asks about it. */
export type Asked = FunctionArgs<typeof api.photos.images.visible>["files"][number];

/** Every file of a photo, seen in its place or in an album. */
export const everyRendition = (
  photoId: string,
  version = SEEDED,
  albumId: string | null = null,
): ReadonlyArray<Asked> =>
  photoRenditions.map((rendition) => ({ photoId, version, rendition, albumId }));

/** What the media server hears about `files` for one session, as the kinds of its answers. */
export const heard = async (
  core: CoreStack,
  { userId, sessionId }: Pick<Session, "userId" | "sessionId">,
  files: ReadonlyArray<Asked>,
) =>
  (
    await runServer(
      core,
      api.photos.images.visible,
      { userId, sessionId, files: [...files] },
      serverFunctions.photosVisible.result,
    )
  ).map((answer) => answer?.kind ?? null);

/** Makes an album of `owner` that holds `photoIds`, 200 a call. */
export const makeAlbum = async (
  owner: Session,
  photoIds: ReadonlyArray<Id<"photos">> = [],
  name = `Album ${unique()}`,
): Promise<Id<"photoAlbums">> => {
  const { albumId } = await owner.signedIn.client.mutation(api.photos.albums.create, { name });

  await putIn(owner, albumId, photoIds);

  return albumId;
};

/** Adds photos to an album as `who`, 200 a call. */
export const putIn = async (
  who: Session,
  albumId: Id<"photoAlbums">,
  photoIds: ReadonlyArray<Id<"photos">>,
): Promise<void> => {
  await inOrder(
    Array.from({ length: Math.ceil(photoIds.length / 200) }, (_, n) =>
      photoIds.slice(n * 200, (n + 1) * 200),
    ),
    async (batch) =>
      who.signedIn.client.mutation(api.photos.albums.addPhotos, { albumId, photoIds: batch }),
  );
};

/** Puts every photo of a place's timeline into an album as its owner's, 2,000 a call. */
export const fillAlbum = async (
  stack: CoreStack,
  albumId: Id<"photoAlbums">,
  place: PlaceId,
  after = -Infinity,
): Promise<void> => {
  const last = await runFunction(
    stack,
    internal.photos.probe.fill,
    { albumId, place, after },
    Schema.NullOr(Schema.Finite),
  );

  if (last !== null) await fillAlbum(stack, albumId, place, last);
};

/** Shares an album as its owner with a person in a role, or with the household. */
export const shareAlbum = async (
  owner: Session,
  albumId: Id<"photoAlbums">,
  who: Session | "household",
  role: "viewer" | "collaborator" = "viewer",
): Promise<void> => {
  await owner.signedIn.client.mutation(api.photos.albums.share, {
    albumId,
    principal:
      who === "household" ? { kind: "household" } : { kind: "user", userId: who.userId, role },
  });
};

/** A page of an album as a client reads it. */
export type AlbumPage = FunctionReturnType<typeof api.photos.albums.items>;

/** One page of an album's photos, 200 from the start unless `paginationOpts` say otherwise. */
export const albumPage = (
  { signedIn }: Session,
  albumId: Id<"photoAlbums">,
  paginationOpts: PageArgs["paginationOpts"] = { numItems: 200, cursor: null },
): Promise<AlbumPage> =>
  signedIn.client.query(api.photos.albums.items, { albumId, paginationOpts });

/** An album as it is stored. */
export const storedAlbum = (stack: CoreStack, albumId: Id<"photoAlbums">) =>
  runFunction(
    stack,
    internal.photos.probe.album,
    { albumId },
    Schema.Struct({
      detailsId: Schema.NullOr(Schema.declare(isDetailsId)),
      count: Schema.NullOr(Schema.Finite),
      entries: Schema.Finite,
      first: Schema.Array(
        Schema.Struct({
          id: Schema.declare(isEntryId),
          photoId: Schema.declare(isPhotoId),
          addedBy: Schema.declare(isUserId),
          takenAt: Schema.Finite,
          addedAt: Schema.Finite,
        }),
      ),
      grants: Schema.Array(
        Schema.Struct({
          id: Schema.declare(isGrantId),
          principal: Schema.String,
          level: Schema.String,
        }),
      ),
    }),
  );
