import { paginationOptsValidator, paginationResultValidator } from "convex/server";
import { v } from "convex/values";
import type { Validator } from "convex/values";

import { mutation, query } from "./command.ts";
import type { Command } from "./command.ts";

const nullable = <T, FieldPaths extends string>(validator: Validator<T, "required", FieldPaths>) =>
  v.union(validator, v.null());

/** Where a photo lives, which decides who sees it: a person's own vault, or a photo library. */
const place = v.union(v.id("photoVaults"), v.id("libraries"));

/**
 * The shelves a person browses. `timeline` is every photo neither archived nor in the trash;
 * `archive` keeps photos out of the timeline. Only photos in a vault can be archived or in the
 * trash, since a library shows its folder as it is.
 */
const shelf = v.union(v.literal("timeline"), v.literal("archive"), v.literal("trash"));

/** The shelf to list, the timeline when left out. */
const listedShelf = v.optional(shelf);

/**
 * The earliest time a photo in the trash is deleted for good, in Unix milliseconds; null for one on
 * another shelf. It goes within the day after, and later when the server was off meanwhile. Taking
 * it out of the trash before it is deleted keeps it.
 */
const goesAt = nullable(v.number());

/**
 * What opens each picture of a photo, for the session that read it alone: null for one there is none
 * of. A seal goes in the photo's address on the media server, whose parts are
 * `/photos/image/<id>/<version>/<rendition>/<seal>?ticket=<ticket>`, with the version `0` while the
 * photo has none, and the ticket of `photos.images.pass`, asked for in the same session. A photo read
 * from an album takes `&album=<album id>` too, which opens one the person sees only there. A seal
 * stays the same until the version changes, and each request checks again that the person may see the
 * photo.
 */
const pictureSeals = v.object({
  /** A JPEG for a grid. */
  thumb: nullable(v.string()),
  /** A JPEG for a screen. */
  preview: nullable(v.string()),
});

/**
 * What a photo's row in a grid needs. `takenAt` is the wall-clock time where it was taken, written
 * as if that were UTC, so a holiday photo files under the day its people lived. A photo the server
 * has not read yet is `processing`, and one it could not read is `failed`; either has no size,
 * blur, or version.
 */
const tile = v.object({
  id: v.id("photos"),
  /** Names the pictures made from the file, and changes when they are made again. */
  version: nullable(v.string()),
  takenAt: v.number(),
  /** Orders photos of one moment. Lists go by `takenAt` and then by this text, the greatest first. */
  tie: v.string(),
  /**
   * Whether it is in your vault, where you can archive it or put it in the trash: not one of a photo
   * library, nor one that an album lends you.
   */
  inVault: v.boolean(),
  kind: v.union(v.literal("image"), v.literal("video")),
  /** Size in pixels as it is shown, after any rotation. */
  width: nullable(v.number()),
  height: nullable(v.number()),
  /** A video's length; null for an image, also for a Live Photo. */
  durationMs: nullable(v.number()),
  /**
   * Whether it is a Live Photo: an image with a clip of a few seconds, its other file, which
   * `photos.assets.get` tells of. No list holds or counts the clip.
   */
  live: v.boolean(),
  /** A thumbhash in base64, drawn until the picture loads. */
  blur: nullable(v.string()),
  /** Whether it is one of your favorites. */
  favorite: v.boolean(),
  state: v.union(v.literal("processing"), v.literal("ready"), v.literal("failed")),
  seals: pictureSeals,
});

/** What of a Live Photo's clip everyone who sees the photo is told. */
const clipFields = {
  /** Goes in the clip's addresses, with its version. `photos.assets.get` answers the photo to it. */
  id: v.id("photos"),
  version: nullable(v.string()),
  durationMs: nullable(v.number()),
};

const camera = v.object({
  make: nullable(v.string()),
  model: nullable(v.string()),
  lens: nullable(v.string()),
  /** The aperture as its f-number: 1.8 for f/1.8. */
  aperture: nullable(v.number()),
  exposureSeconds: nullable(v.number()),
  iso: nullable(v.number()),
  focalLengthMm: nullable(v.number()),
});

/** Someone named on an album: its owner, or who added a photo. */
const contributor = v.object({ id: v.id("users"), name: v.string() });

const albumId = v.id("photoAlbums");

const album = v.object({
  id: albumId,
  name: v.string(),
  /** Null while the album of an account that was deleted is deleted. */
  owner: nullable(contributor),
  /** What you may do with it. A collaborator also adds and removes photos. */
  access: v.union(v.literal("owner"), v.literal("collaborator"), v.literal("viewer")),
  /** Everyone on this server sees it (`shared`), or only its owner and people named (`private`). */
  visibility: v.union(v.literal("private"), v.literal("shared")),
  /** Whether it is shared with anyone by name, which a `private` album can be. */
  sharedWithPeople: v.boolean(),
  /**
   * How many photos it holds, those you cannot see and those in the trash included, so it is not how
   * many you see; null unless you own it or collaborate on it, so a viewer does not learn that there
   * are more.
   */
  count: nullable(v.number()),
  /**
   * The newest photo in it that you may see; null when you see none, or none of its newest: a list
   * looks at 20 or more photos of each album, and one album alone at its newest 1,000.
   */
  cover: nullable(tile),
  /** When it was last renamed, shared, or given or rid of photos, even ones you cannot see. */
  updatedAt: v.number(),
});

/**
 * Each photo a command moved and the shelf it is on now. One that was there already is left out, so
 * whoever takes the change back takes back no more than it did.
 */
const moved = v.array(v.object({ id: v.id("photos"), shelf }));

/** How much room a person's vault takes, and how much it may. */
export const photoRoom = v.object({
  /**
   * The originals in it, the archive and the trash included, and the files it is being sent. The
   * photos of libraries don't count, nor do previews.
   */
  usedBytes: v.number(),
  /** The most it may take, or null when only the server's disk is the limit. */
  limitBytes: nullable(v.number()),
});

/** Up to 200 different photos, which the command changes all of or, when it refuses one, none. */
const photoIds = v.array(v.id("photos"));

export const photos: ReadonlyArray<Command> = [
  query("photos.vault.get", {
    summary: "Show your private photo vault and the bytes it holds; null before your first upload",
    scope: "photos:read",
    args: {},
    result: nullable(
      v.object({
        id: v.id("photoVaults"),
        /** The size of every original in it, the archive and the trash included. */
        bytes: v.number(),
      }),
    ),
  }),

  query("photos.vault.storage", {
    summary:
      "Show how much room your private photos take, in bytes, and the limit an admin set for them, null for none; emptying the trash frees what it takes",
    scope: "photos:read",
    args: {},
    result: photoRoom,
  }),

  query("photos.timeline.months", {
    summary:
      "Count your photos month by month, newest first, over your vault and the photo libraries shared with you, or in one place: those on the timeline unless you name the archive or the trash",
    scope: "photos:read",
    args: { shelf: listedShelf, place: v.optional(place) },
    result: v.array(
      v.object({
        /** The year and month, such as `2024-07`. */
        month: v.string(),
        count: v.number(),
      }),
    ),
  }),
  query("photos.timeline.page", {
    summary:
      "List your photos by the date they were taken, newest first, over your vault and the photo libraries shared with you, or in one place or month: those on the timeline unless you name the archive or the trash, where goesAt is the earliest time each is deleted for good, in Unix milliseconds",
    scope: "photos:read",
    args: {
      shelf: listedShelf,
      place: v.optional(place),
      /** Only this year and month, such as `2024-07`. */
      month: v.optional(v.string()),
      paginationOpts: paginationOptsValidator,
    },
    result: paginationResultValidator(v.object({ ...tile.fields, goesAt })),
  }),

  query("photos.assets.get", {
    summary:
      "Show a photo of your vault or a photo library: its name, size, camera, where and when it was taken, its place, the seals of all its files, and, in the trash, goesAt, the earliest time it is deleted for good, in Unix milliseconds; name the album you see someone else's photo in, which shows its pictures, its date, and who added it. A Live Photo's clip is in clip, with an id, version, and seals of its own, which open it at the same address as any photo's file",
    scope: "photos:read",
    args: { photoId: v.id("photos"), albumId: v.optional(v.id("photoAlbums")) },
    result: v.union(
      v.object({
        ...tile.fields,
        /** You see it in its place, your vault or a photo library. */
        seenIn: v.literal("place"),
        /** Whether the album you named shows it to you too; false when you named none. */
        inAlbum: v.boolean(),
        /** Those of a list, and what opens the files a viewer plays and saves. */
        seals: v.object({
          ...pictureSeals.fields,
          /** The copy of a video that browsers play. */
          play: nullable(v.string()),
          /** The file itself, which may hold where the photo was taken. */
          original: nullable(v.string()),
        }),
        /** The clip of a Live Photo, null for any other. Whatever is done to the photo is done to both. */
        clip: nullable(
          v.object({
            ...clipFields,
            name: v.string(),
            bytes: v.number(),
            seals: v.object({ play: nullable(v.string()), original: nullable(v.string()) }),
          }),
        ),
        /** `missing` is a photo in a library whose file is gone from its folder. */
        shelf: v.union(...shelf.members, v.literal("missing")),
        goesAt,
        name: v.string(),
        bytes: v.number(),
        /** Minutes ahead of UTC where it was taken, or null when the file does not say. */
        takenOffset: nullable(v.number()),
        /** What `takenAt` was read from; `filename` and `modified` are guesses. */
        takenFrom: v.union(v.literal("exif"), v.literal("filename"), v.literal("modified")),
        camera: nullable(camera),
        position: nullable(v.object({ lat: v.number(), lng: v.number() })),
        place: v.union(
          v.object({ kind: v.literal("vault"), id: v.id("photoVaults") }),
          v.object({ kind: v.literal("library"), id: v.id("libraries"), name: v.string() }),
        ),
      }),
      v.object({
        ...tile.fields,
        /** You see it only through the album, which lends it. */
        seenIn: v.literal("album"),
        /** The file itself stays with its owner, as it may hold where the photo was taken. */
        seals: v.object({
          ...pictureSeals.fields,
          play: nullable(v.string()),
          original: v.null(),
        }),
        clip: nullable(
          v.object({
            ...clipFields,
            seals: v.object({ play: nullable(v.string()), original: v.null() }),
          }),
        ),
        /** Whose photo it is. */
        addedBy: nullable(contributor),
      }),
    ),
  }),
  mutation("photos.assets.archive", {
    summary:
      "Archive up to 200 photos in your vault, which keeps them out of the timeline, or bring them back to it. Answers each photo it moved and its shelf",
    does: "edits",
    scope: "photos:edit",
    args: { photoIds, archived: v.boolean() },
    result: moved,
  }),
  mutation("photos.assets.trash", {
    summary:
      "Move up to 200 photos in your vault to the trash, where they can still be restored for 30 days before they are deleted for good; only time the server is on counts. Only a person can delete them sooner, with lar photos trash empty --confirm. With from, moves only those on that shelf now. Answers each photo it moved and its shelf",
    does: "deletes",
    scope: "photos:edit",
    args: {
      photoIds,
      from: v.optional(v.union(v.literal("timeline"), v.literal("archive"))),
    },
    result: moved,
  }),
  mutation("photos.assets.restore", {
    summary:
      "Take up to 200 photos out of the trash, back to the timeline or archive they were in. Answers each photo it moved and its shelf",
    does: "edits",
    scope: "photos:edit",
    args: { photoIds },
    result: moved,
  }),
  mutation("photos.assets.favorite", {
    summary:
      "Add up to 200 photos to your favorites, or take them out. Answers the photos it added or took out",
    does: "adds",
    scope: "photos:play",
    args: { photoIds, favorite: v.boolean() },
    /** One that was a favorite already, or none, is left out. */
    result: photoIds,
  }),

  query("photos.trash.get", {
    summary:
      "Count the photos in your trash, with a mark of what is there now: photos.trash.empty takes it as asOf, and then deletes nothing that was put there after you looked",
    scope: "photos:read",
    args: {},
    result: v.object({
      photos: v.number(),
      /** Null for a trash with nothing in it. */
      asOf: nullable(v.number()),
    }),
  }),
  mutation("photos.trash.empty", {
    summary:
      "Delete everything in your trash for good, and answer how many photos that is; nothing brings them back. The photos go within seconds, or minutes for thousands, and their original files within hours, both files of a Live Photo unless a duplicate you keep needs the clip. A photo you put in the trash later stays, and so does one you restore before it is deleted. With asOf, the mark photos.trash.get gave, a photo put there since that look stays too. After a restored backup look again with photos.trash.get, since an older mark can take a photo you had rescued. Pass confirm to say you mean it",
    does: "deletes",
    scope: "photos:edit",
    // Nothing undoes it, so it takes a person: no key, and no agent with their session.
    refusesKeys: true,
    tool: "never",
    args: {
      /** Whether you mean it: anything but true is refused. */
      confirm: v.boolean(),
      asOf: v.optional(v.number()),
    },
    result: v.object({ photos: v.number() }),
  }),

  mutation("photos.images.pass", {
    summary:
      "Get a ticket of up to 6 hours that loads the pictures and files of your photos from the media server, at /photos/image/<id>/<version, or 0 for none>/<thumb, preview, play, or original>/<that one's seal>?ticket=<ticket>, with &album=<album id> after it for a photo you see in an album. Ask in the session that read the seals: they open nothing with another's ticket, and each lar command run with an API key is a session of its own",
    does: "adds",
    scope: "photos:read",
    // The guest address, which agents from the internet come in at, serves no photo.
    tool: "household",
    args: {},
    result: v.object({ ticket: v.string(), expiresAt: v.number() }),
  }),

  query("photos.favorites.list", {
    summary: "List your favorite photos by the date they were taken, newest first",
    scope: "photos:read",
    args: { paginationOpts: paginationOptsValidator },
    result: paginationResultValidator(tile),
  }),

  query("photos.albums.list", {
    summary:
      "List your photo albums and those shared with you or with everyone, each with a cover, in no order of their names or dates. One with visibility private and sharedWithPeople true is shared with people by name, not with everyone",
    scope: "photos:read",
    args: { paginationOpts: paginationOptsValidator },
    result: paginationResultValidator(album),
  }),
  query("photos.albums.get", {
    summary:
      "Show a photo album: its name, owner, cover, what you may do with it, and who sees it: with visibility shared everyone on this server, with private only its owner, and people it is shared with by name when sharedWithPeople is true",
    scope: "photos:read",
    args: { albumId },
    result: album,
  }),
  query("photos.albums.items", {
    summary:
      "List the photos of an album that you may see, by the date they were taken, oldest first. If the album changes between two pages, a photo can be missing or come twice",
    scope: "photos:read",
    args: { albumId, paginationOpts: paginationOptsValidator },
    /**
     * A page reads past the photos you cannot see and does not say so. It is shorter than asked at
     * the end, or once it has looked at 1,000 photos, so go on until `isDone`.
     */
    result: paginationResultValidator(
      v.object({
        ...tile.fields,
        /** Whether only the album shows it to you, so once it is out you can't put it back. */
        lent: v.boolean(),
      }),
    ),
  }),
  mutation("photos.albums.create", {
    summary: "Create an empty photo album that only you see until you share it",
    does: "adds",
    scope: "photos:edit",
    args: {
      /** 1 to 120 printable characters. */
      name: v.string(),
    },
    result: v.object({ albumId }),
  }),
  mutation("photos.albums.rename", {
    summary: "Rename a photo album you own",
    does: "edits",
    scope: "photos:edit",
    args: { albumId, name: v.string() },
    result: v.null(),
  }),
  mutation("photos.albums.remove", {
    summary:
      "Delete a whole photo album you own and stop sharing it; the photos in it stay where they are",
    does: "deletes",
    scope: "photos:edit",
    args: { albumId },
    result: v.null(),
  }),
  mutation("photos.albums.addPhotos", {
    summary:
      "Add up to 200 photos of your vault, or of photo libraries you see, to an album you own or collaborate on (10,000 photos at most). Everyone in this album sees those of your vault: the people it is shared with, or everyone on this server when it is shared with everyone. Its owner can share it with more people later, so ask before you add private photos to a shared album or someone else's. Photos of a library show only to people who see that library. Answers the photos it added",
    does: "adds",
    scope: "photos:edit",
    args: { albumId, photoIds },
    /** One that was in it already is left out. */
    result: photoIds,
  }),
  mutation("photos.albums.removePhotos", {
    summary:
      "Take up to 200 photos out of an album you own or collaborate on; the photos themselves stay where they are. Only the person who added a photo of their vault can put it back. Answers the photos it took out",
    does: "edits",
    scope: "photos:edit",
    args: { albumId, photoIds },
    /** One that was not in it is left out. */
    result: photoIds,
  }),
  query("photos.albums.lends", {
    summary:
      "Tell whether someone added photos of their own vault to an album you own. Those leave it when they can't edit it any more, and only they can put them back, so look before you stop sharing with them or make them a viewer",
    scope: "photos:read",
    args: { albumId, userId: v.id("users") },
    /** It looks at 1,000 of their photos at most, and says yes when there are more. */
    result: v.object({ lends: v.boolean() }),
  }),
  mutation("photos.albums.share", {
    summary:
      "Share a photo album you own with everyone on this server, who can look at it, or with one person as a viewer (default) or a collaborator, who also adds and removes photos. Making a collaborator a viewer takes the photos of their vault out",
    does: "edits",
    scope: "photos:edit",
    refusesKeys: true,
    args: {
      albumId,
      principal: v.union(
        v.object({
          kind: v.literal("user"),
          userId: v.id("users"),
          role: v.optional(v.union(v.literal("viewer"), v.literal("collaborator"))),
        }),
        v.object({ kind: v.literal("household") }),
      ),
    },
    result: v.null(),
  }),
  mutation("photos.albums.unshare", {
    summary:
      "Stop sharing a photo album with a person or with everyone at once (household), or leave one shared with you; naming no one stops sharing it at all. The photos a collaborator added from their vault leave the album with them",
    does: "edits",
    scope: "photos:edit",
    args: {
      albumId,
      principal: v.optional(
        v.union(
          v.object({ kind: v.literal("user"), userId: v.id("users") }),
          v.object({ kind: v.literal("household") }),
        ),
      ),
    },
    result: v.null(),
  }),
];
