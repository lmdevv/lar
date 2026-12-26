import { serverFunctions } from "@lar-media/contracts/server-functions";
import { loadPhotoSeals, photoRenditions, versionInAddress } from "@lar-media/contracts/photo-seal";
import type { PhotoRendition } from "@lar-media/contracts/photo-seal";
import { PERSONAL_TICKET_MAX_MS } from "@lar-media/contracts/ticket";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import { api, internal } from "../../convex/_generated/api";
import { insertByHand, logMark, patchByHand, runFunction, usageSince } from "../admin";
import { listings, member, openTile, sharedAdmin, sharedDevice } from "../devices";
import { guestOf } from "../guests";
import { movie, seedLibrary, sessionOf, share } from "../probe";
import type { Session } from "../probe";
import { runServer, runServerAs } from "../service";
import { refusal, signInAs, unique } from "../sign-in";
import { coreStackFromEnvFile } from "../stack-env";
import type { CoreStack } from "../stack-env";
import { deploymentTicketKeys, deploymentTicketKeysText } from "../ticket-keys";
import { addPhotos, keyFor, makeLibrary, makeVault, timelinePage } from "./seed";

const stack = coreStackFromEnvFile();

const JULY = Date.UTC(2024, 6, 15);

/** The version the seam gives every photo it adds. */
const SEEDED = "seeded";

interface Asked {
  readonly photoId: string;
  readonly version: string;
  readonly rendition: PhotoRendition;
}

const thumb = (photoId: string, version = SEEDED): Asked => ({
  photoId,
  version,
  rendition: "thumb",
});

const originalOf = (photoId: string, version = SEEDED): Asked => ({
  photoId,
  version,
  rendition: "original",
});

const everyRendition = (photoId: string, version = SEEDED): ReadonlyArray<Asked> =>
  photoRenditions.map((rendition) => ({ photoId, version, rendition }));

/** What the media server hears about `files` for one session, as the kinds of its answers. */
const heard = async (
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

const vaultPhoto = async (core: CoreStack, label: string) => {
  const owner = await member(core, label);
  const vaultId = await makeVault(core, owner.userId);
  const [photoId] = await addPhotos(core, vaultId, [{ name: "beach.jpg", takenAt: JULY }]);

  if (photoId === undefined) throw new Error("the vault took no photo");

  return { owner, vaultId, photoId };
};

describe.skipIf(stack === undefined)("a photo's files", { timeout: 120_000 }, () => {
  it("open to a vault's owner in each session of theirs, and to no one else", async () => {
    if (stack === undefined) return;
    const admin = await sharedAdmin(stack);
    const { owner, photoId } = await vaultPhoto(stack, "images-owner");
    const other = await member(stack, "images-other");
    const files = everyRendition(photoId);

    expect(await heard(stack, owner, files)).toEqual(["made", "made", null, "original"]);
    expect(await heard(stack, await sessionOf(await signInAs(stack, owner.person)), files)).toEqual(
      ["made", "made", null, "original"],
    );

    const nothing = files.map(() => null);

    expect(await heard(stack, other, files)).toEqual(nothing);
    expect(await heard(stack, admin, files)).toEqual(nothing);
    // Another's session under the owner's name, and the owner's under another's.
    expect(await heard(stack, { ...other, userId: owner.userId }, files)).toEqual(nothing);
    expect(await heard(stack, { ...owner, userId: other.userId }, files)).toEqual(nothing);
  });

  it("answer each of a page's files, and nothing for another version or no photo", async () => {
    if (stack === undefined) return;
    const { owner, vaultId, photoId } = await vaultPhoto(stack, "images-versions");

    const [unread = ""] = await runFunction(
      stack,
      internal.photos.probe.upload,
      { vaultId, names: ["new.heic"] },
      Schema.Array(Schema.String),
    );

    expect(
      await heard(stack, owner, [
        thumb(photoId, "older"),
        thumb(photoId),
        thumb("not-an-id"),
        thumb(vaultId),
        thumb(photoId, versionInAddress(null)),
        thumb(unread, versionInAddress(null)),
        originalOf(unread, versionInAddress(null)),
        thumb(photoId),
      ]),
    ).toEqual([null, "made", null, null, null, null, "original", "made"]);

    const [original] = await runServer(
      stack,
      api.photos.images.visible,
      {
        userId: owner.userId,
        sessionId: owner.sessionId,
        files: [originalOf(photoId)],
      },
      serverFunctions.photosVisible.result,
    );

    expect(original).toMatchObject({
      kind: "original",
      photo: { name: "beach.jpg", bytes: 1000, source: { kind: "upload", vaultId } },
    });
  });

  it("close when a library stops being shared, and hide an original whose file is gone", async () => {
    if (stack === undefined) return;
    const admin = await sharedAdmin(stack);
    const viewer = await member(stack, "images-viewer");
    const libraryId = await makeLibrary(stack, admin, `Shared ${unique()}`);
    const user = { kind: "user" as const, userId: viewer.userId };
    const [photoId = ""] = await addPhotos(stack, libraryId, [{ name: "a", takenAt: JULY }]);
    const files = everyRendition(photoId);

    expect(await heard(stack, viewer, files)).toEqual([null, null, null, null]);

    await share(admin, libraryId, user, "view");
    expect(await heard(stack, viewer, files)).toEqual(["made", "made", null, "original"]);

    await runFunction(
      stack,
      internal.photos.probe.replay,
      { place: libraryId, calls: [[{ kind: "find", at: 0 }]] },
      Schema.Null,
    );
    expect(await heard(stack, viewer, files)).toEqual(["made", "made", null, null]);

    await admin.signedIn.client.mutation(api.core.permissions.grants.remove, {
      resource: { type: "library", id: libraryId },
      principal: user,
    });
    expect(await heard(stack, viewer, files)).toEqual([null, null, null, null]);
  });

  it("offer no picture of a photo the server had no permission to read", async () => {
    if (stack === undefined) return;
    const { owner, photoId } = await vaultPhoto(stack, "images-denied");

    await patchByHand(stack, "photos", [photoId], {
      state: "failed",
      denied: true,
      version: null,
    });

    const { seals } = await owner.signedIn.client.query(api.photos.assets.get, { photoId });

    expect([seals.thumb, seals.preview, seals.play]).toEqual([null, null, null]);

    // The file may be opened by the time someone asks, which the media server finds out.
    expect(await heard(stack, owner, everyRendition(photoId, versionInAddress(null)))).toEqual([
      null,
      null,
      null,
      "original",
    ]);
  });

  // No copy is coming when the file was gone as one was to be made.
  it.each([
    { play: null, copy: null },
    { play: "processing", copy: null },
    { play: "failed", copy: null },
    { play: "ready", copy: "made" },
  ] as const)("offer a video's pictures, and its copy as $copy when it is $play", async (video) => {
    if (stack === undefined) return;
    const { owner, photoId } = await vaultPhoto(stack, "images-copy");

    await patchByHand(stack, "photos", [photoId], { kind: "video", play: video.play });

    const { seals } = await owner.signedIn.client.query(api.photos.assets.get, { photoId });

    expect(seals.play === null).toBe(video.copy === null);
    expect(await heard(stack, owner, everyRendition(photoId))).toEqual([
      "made",
      "made",
      video.copy,
      "original",
    ]);
  });

  it.each([
    {
      scope: "photos:read",
      gives: "every file, and no change",
      given: { pass: "accepted", file: "original", favorite: "forbidden", archive: "forbidden" },
    },
    {
      scope: "photos:play",
      gives: "favorites, and no file",
      given: { pass: "forbidden", file: null, favorite: "accepted", archive: "forbidden" },
    },
    {
      scope: "photos:edit",
      gives: "changes, and no file",
      given: { pass: "forbidden", file: null, favorite: "forbidden", archive: "accepted" },
    },
  ] as const)("with $scope alone, give $gives", async ({ scope, given }) => {
    if (stack === undefined) return;
    const { owner, photoId } = await vaultPhoto(stack, "images-scope");
    const key = await keyFor(stack, owner, [scope]);
    const { client } = key;
    const photoIds = [photoId];
    const [file] = await heard(stack, await sessionOf(key), [originalOf(photoId)]);

    expect({
      pass: await refusal(client.mutation(api.photos.images.pass, {})),
      file,
      favorite: await refusal(
        client.mutation(api.photos.assets.favorite, { photoIds, favorite: true }),
      ),
      archive: await refusal(
        client.mutation(api.photos.assets.archive, { photoIds, archived: true }),
      ),
    }).toEqual(given);
  });

  it("close with the session, and never open to a tile or a guest", async () => {
    if (stack === undefined) return;
    const listed = listings();
    const admin = await sharedAdmin(stack);
    const { owner, photoId } = await vaultPhoto(stack, "images-sessions");
    const files = [thumb(photoId)];

    const films = await seedLibrary(stack, owner, {
      name: `Films ${unique()}`,
      kind: "movies",
      items: [movie("Shared film", 7)],
    });

    const [titleId] = films.itemIds;

    if (titleId === undefined) throw new Error("seed made no title");

    await admin.signedIn.client.mutation(api.core.guests.allow, {
      userId: owner.userId,
      allowed: true,
    });

    const guest = await guestOf(stack, owner, {
      domain: "movies",
      ref: { type: "title", id: titleId },
    });

    expect(await heard(stack, guest, files)).toEqual([null]);
    expect(await refusal(guest.signedIn.client.mutation(api.photos.images.pass, {}))).toBe(
      "forbidden",
    );

    try {
      await listed.adult(owner);

      const tile = await sessionOf(
        await openTile(stack, await sharedDevice(stack, admin), owner.userId, {
          kind: "password",
          by: owner.userId,
          password: owner.person.password,
        }),
      );

      expect(tile.userId).toBe(owner.userId);
      expect(await heard(stack, tile, files)).toEqual([null]);
      expect(await refusal(tile.signedIn.client.mutation(api.photos.images.pass, {}))).toBe(
        "forbidden",
      );
    } finally {
      await listed.clear();
    }

    const second = await sessionOf(await signInAs(stack, owner.person));

    expect(await heard(stack, second, files)).toEqual(["made"]);
    await owner.signedIn.client.mutation(api.core.auth.sessions.end, {
      sessionId: second.sessionId,
    });
    expect(await heard(stack, second, files)).toEqual([null]);
    expect(await heard(stack, owner, files)).toEqual(["made"]);
  });

  it("are the media server's to ask about, a hundred at a time", async () => {
    if (stack === undefined) return;
    const { owner, photoId } = await vaultPhoto(stack, "images-service");
    const { userId, sessionId } = owner;
    const files = Array.from({ length: 101 }, () => thumb(photoId));

    expect(
      await refusal(
        runServerAs(
          stack,
          owner.signedIn,
          api.photos.images.visible,
          { userId, sessionId, files: [thumb(photoId)] },
          serverFunctions.photosVisible.result,
        ),
      ),
    ).toBe("forbidden");
    expect(await refusal(heard(stack, owner, files))).toBe("invalid_args");
    expect(await heard(stack, owner, files.slice(1))).toEqual(files.slice(1).map(() => "made"));
  });

  it("have a seal in every read for each rendition there is, for that session alone", async () => {
    if (stack === undefined) return;
    const { owner, photoId } = await vaultPhoto(stack, "images-seals");
    const loaded = await loadPhotoSeals(deploymentTicketKeysText());

    if (!loaded.ok) throw loaded.error;

    const { client } = owner.signedIn;
    const { seals } = await client.query(api.photos.assets.get, { photoId });

    expect(seals.play).toBeNull();

    const opened = await Promise.all(
      (["thumb", "preview", "original"] as const).map(async (rendition) => {
        const file = { photoId, version: SEEDED, rendition };

        return [
          await loaded.value.opens(seals[rendition] ?? "", owner.sessionId, file),
          await loaded.value.opens(seals[rendition] ?? "", "another", file),
        ];
      }),
    );

    expect(opened).toEqual(opened.map(() => [true, false]));

    await client.mutation(api.photos.assets.favorite, { photoIds: [photoId], favorite: true });

    const favorites = await client.query(api.photos.favorites.list, {
      paginationOpts: { numItems: 10, cursor: null },
    });

    const listed = [...(await timelinePage(owner.signedIn)).page, ...favorites.page];

    const { thumb: small, preview } = seals;

    // A list pays for the pictures it shows, not for the files a viewer asks for.
    expect(listed.map((tile) => tile.seals)).toEqual([
      { thumb: small, preview },
      { thumb: small, preview },
    ]);
  });

  it("read a library's folders once, however many of its originals are asked for", async () => {
    if (stack === undefined) return;
    const owner = await sharedAdmin(stack);
    const libraryId = await makeLibrary(stack, owner, `Folders ${unique()}`);

    await insertByHand(
      stack,
      "libraryFolders",
      Array.from({ length: 15 }, (_, n) => ({ libraryId, path: `/more-${unique()}/${n}` })),
    );

    const photoIds = await addPhotos(
      stack,
      libraryId,
      Array.from({ length: 50 }, (_, n) => ({ name: `${n}.jpg`, takenAt: JULY + n })),
    );

    const mark = await logMark(stack);

    const files = photoIds.map((id) => originalOf(id));

    expect(await heard(stack, owner, files)).toEqual(files.map(() => "original"));

    const [usage] = await usageSince(stack, mark, api.photos.images.visible, 1);

    // One read a photo, and what the session, the library, and its folders take together.
    expect(usage?.reads).toBeLessThan(100);
  });

  it("open with a pass for the person's photos, the same one for hours, which ends with the session", async () => {
    if (stack === undefined) return;
    const { owner } = await vaultPhoto(stack, "images-pass");
    const ring = await deploymentTicketKeys();
    const { client } = owner.signedIn;
    const { ticket, expiresAt } = await client.mutation(api.photos.images.pass, {});
    const left = expiresAt - Date.now();

    expect(left).toBeLessThanOrEqual(PERSONAL_TICKET_MAX_MS);
    expect(left).toBeGreaterThan(PERSONAL_TICKET_MAX_MS / 2 - 5000);

    const route = {
      purposes: ["image" as const],
      resource: { kind: "photos" as const, id: owner.userId },
    };

    const admit = (session: "live" | "ended") =>
      ring.admit({ ticket, route, readSession: async () => session }, Date.now());

    expect(await admit("live")).toMatchObject({
      ok: true,
      value: { claims: { principal: { userId: owner.userId, sessionId: owner.sessionId } } },
    });
    expect(await admit("ended")).toMatchObject({ ok: false, error: { reason: "session_ended" } });

    // Two calls either side of the hour that a new pass begins at differ, so one more is the same.
    const again = [
      (await client.mutation(api.photos.images.pass, {})).ticket,
      (await client.mutation(api.photos.images.pass, {})).ticket,
    ];

    expect(new Set([ticket, ...again]).size).toBeLessThanOrEqual(2);
    expect(again.at(0) === ticket || again.at(0) === again.at(1)).toBe(true);
  });

  it("get no pass that a session about to end would leave expired", async () => {
    if (stack === undefined) return;
    const { owner } = await vaultPhoto(stack, "images-short-pass");

    const endsIn = (ms: number) =>
      patchByHand(stack, "authSessions", [owner.sessionId], { expirationTime: Date.now() + ms });

    const pass = () => owner.signedIn.client.mutation(api.photos.images.pass, {});

    await endsIn(60_000);

    const left = (await pass()).expiresAt - Date.now();

    expect(left).toBeGreaterThan(50_000);
    expect(left).toBeLessThanOrEqual(60_000);

    await endsIn(990);
    expect(await refusal(pass())).toBe("unauthenticated");
  });
});
