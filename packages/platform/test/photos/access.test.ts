import { makeFunctionReference } from "convex/server";
import type { FunctionReference } from "convex/server";
import { ConvexError } from "convex/values";
import type { Value } from "convex/values";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import { api, internal } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { inOrder } from "../../convex/core/lib/inOrder";
import { callFunction, insertByHand, runFunction } from "../admin";
import { listings, member, openTile, sharedAdmin, sharedDevice } from "../devices";
import type { Member } from "../devices";
import { guestOf } from "../guests";
import { importGrants, movie, seedLibrary, share } from "../probe";
import type { Session } from "../probe";
import { runServer } from "../service";
import { refusal, signIn, unique } from "../sign-in";
import type { SignedIn } from "../sign-in";
import { coreStackFromEnvFile } from "../stack-env";
import type { CoreStack } from "../stack-env";
import { addPhotos, idsOf, makeLibrary, makeVault, removeAccount, timelinePage } from "./seed";

const stack = coreStackFromEnvFile();

const JULY = Date.UTC(2024, 6, 15);

interface Vault {
  readonly owner: Member;
  readonly vaultId: Id<"photoVaults">;
  readonly photoId: Id<"photos">;
}

const vaultWithPhoto = async (core: CoreStack, label: string): Promise<Vault> => {
  const owner = await member(core, label);
  const vaultId = await makeVault(core, owner.userId);
  const [photoId] = await addPhotos(core, vaultId, [{ name: "beach.jpg", takenAt: JULY }]);

  if (photoId === undefined) throw new Error("the vault took no photo");

  return { owner, vaultId, photoId };
};

/** What each command answers `caller` about a photo that is not theirs to see. */
const answersAbout = async (
  { client }: SignedIn,
  { vaultId, photoId }: Pick<Vault, "vaultId" | "photoId">,
): Promise<ReadonlyArray<string>> => {
  const photoIds = [photoId];

  return Promise.all([
    refusal(client.query(api.photos.assets.get, { photoId })),
    refusal(client.query(api.photos.timeline.months, { shelf: "timeline", place: vaultId })),
    refusal(timelinePage({ client, token: "", refreshToken: "" }, { place: vaultId })),
    refusal(client.mutation(api.photos.assets.archive, { photoIds, archived: true })),
    refusal(client.mutation(api.photos.assets.trash, { photoIds })),
    refusal(client.mutation(api.photos.assets.restore, { photoIds })),
    refusal(client.mutation(api.photos.assets.favorite, { photoIds, favorite: true })),
  ]);
};

const every = (code: string, commands = 7): ReadonlyArray<string> =>
  Array.from({ length: commands }, () => code);

const keyFor = async (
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

const sharing = (name: "list" | "remove" | "set") => `core/permissions/grants:${name}`;

/**
 * What the sharing commands answer `session` about a vault, in full but for the vault's id and the
 * request's. No client can write the call, whose arguments name no vault, so it is sent as another
 * program could.
 */
const sharingAnswers = async (
  core: CoreStack,
  { token }: SignedIn,
  vaultId: Id<"photoVaults">,
): Promise<ReadonlyArray<string>> => {
  const resource = { type: "photoVault", id: vaultId };
  const principal = { kind: "household" };

  const ask = async (
    callable: FunctionReference<"query" | "mutation", "public", Record<string, Value>, unknown>,
    args: Record<string, Value>,
  ) =>
    callFunction(core.url, `Bearer ${token}`, callable, { resource, ...args }, Schema.Unknown).then(
      () => "accepted",
      (cause: unknown) =>
        (cause instanceof ConvexError ? JSON.stringify(cause.data) : String(cause))
          .replaceAll(vaultId, "<vault>")
          .replace(/Request ID: [0-9a-f]+/u, "Request ID"),
    );

  return Promise.all([
    ask(makeFunctionReference<"mutation", Record<string, Value>>(sharing("set")), {
      principal,
      level: "view",
    }),
    ask(makeFunctionReference<"mutation", Record<string, Value>>(sharing("remove")), { principal }),
    ask(makeFunctionReference<"query", Record<string, Value>>(sharing("list")), {
      paginationOpts: { numItems: 10, cursor: null },
    }),
  ]);
};

describe.skipIf(stack === undefined)("who sees a photo", { timeout: 120_000 }, () => {
  it("hides a vault from everyone but its owner, admins and kids included", async () => {
    if (stack === undefined) return;
    const admin = await sharedAdmin(stack);

    const [mine, other, kid] = await Promise.all([
      vaultWithPhoto(stack, "vault-owner"),
      member(stack, "vault-other"),
      member(stack, "vault-kid"),
    ]);

    await admin.signedIn.client.mutation(api.core.restrictions.set, {
      userId: kid.userId,
      restrictions: {
        maxMovieAge: 7,
        hideUnrated: true,
        hideExplicitMusic: true,
        libraries: [],
      },
    });

    expect(await answersAbout(admin.signedIn, mine)).toEqual(every("not_found"));
    expect(await answersAbout(other.signedIn, mine)).toEqual(every("not_found"));
    expect(await answersAbout(kid.signedIn, mine)).toEqual(every("not_found"));

    const others = await Promise.all(
      [admin, other, kid].map(async ({ signedIn }) => ({
        vault: await signedIn.client.query(api.photos.vault.get, {}),
        seen: idsOf(await timelinePage(signedIn)).includes(mine.photoId),
      })),
    );

    expect(others).toEqual(Array.from({ length: 3 }, () => ({ vault: null, seen: false })));

    expect(await mine.owner.signedIn.client.query(api.photos.vault.get, {})).toEqual({
      id: mine.vaultId,
      bytes: 1000,
    });
    expect(idsOf(await timelinePage(mine.owner.signedIn))).toEqual([mine.photoId]);
  });

  it("answers alike about sharing a vault that is there and one that is gone", async () => {
    if (stack === undefined) return;
    const listed = listings();
    const admin = await sharedAdmin(stack);

    const [mine, doomed] = await Promise.all([
      vaultWithPhoto(stack, "vault-sharer"),
      vaultWithPhoto(stack, "vault-shared-gone"),
    ]);

    await removeAccount(admin, doomed.owner);

    try {
      await listed.adult(mine.owner);

      const device = await sharedDevice(stack, admin);

      const tile = await openTile(stack, device, mine.owner.userId, {
        kind: "password",
        by: mine.owner.userId,
        password: mine.owner.person.password,
      });

      const music = await keyFor(stack, mine.owner, ["music:read"]);

      const answers = await Promise.all(
        [mine.owner.signedIn, admin.signedIn, tile, music].map(async (session) => ({
          there: await sharingAnswers(stack, session, mine.vaultId),
          gone: await sharingAnswers(stack, session, doomed.vaultId),
        })),
      );

      for (const { there, gone } of answers) {
        expect(there).toEqual(gone);

        for (const answer of there) expect(answer).toContain("ArgumentValidationError");
      }
    } finally {
      await listed.clear();
    }
  });

  it("opens a vault to its owner alone, whatever grants it has", async () => {
    if (stack === undefined) return;

    const [mine, other] = await Promise.all([
      vaultWithPhoto(stack, "vault-granted"),
      member(stack, "vault-grantee"),
    ]);

    // Grants no command makes.
    await insertByHand(stack, "grants", [
      {
        resourceType: "photoVault",
        resourceId: mine.vaultId,
        principal: other.userId,
        level: "manage",
      },
    ]);

    expect(await answersAbout(other.signedIn, mine)).toEqual(every("not_found"));
    expect(idsOf(await timelinePage(other.signedIn))).toEqual([]);
    expect(idsOf(await timelinePage(mine.owner.signedIn))).toEqual([mine.photoId]);
  });

  it("says a selection has too many places only of places the caller may view", async () => {
    if (stack === undefined) return;
    const admin = await sharedAdmin(stack);
    const who = await vaultWithPhoto(stack, "places-mine");
    const stranger = await vaultWithPhoto(stack, "places-stranger");

    const libraries = await inOrder(
      Array.from({ length: 16 }, (_, n) => n),
      async (n) => makeLibrary(stack, admin, `Places ${n} ${unique()}`),
    );

    importGrants("edit", [who.owner.userId], libraries);

    const shared = (
      await inOrder(libraries, async (id) =>
        addPhotos(stack, id, [{ name: "shared", takenAt: JULY }]),
      )
    ).flat();

    const sixteen = [who.photoId, ...shared.slice(0, 15)];
    const seventeen = [who.photoId, ...shared];
    const { client } = who.owner.signedIn;

    const answers = async (photoIds: ReadonlyArray<Id<"photos">>) => {
      const ids = [...photoIds];

      return Promise.all([
        refusal(client.mutation(api.photos.assets.archive, { photoIds: ids, archived: true })),
        refusal(client.mutation(api.photos.assets.trash, { photoIds: ids })),
        refusal(client.mutation(api.photos.assets.restore, { photoIds: ids })),
        refusal(client.mutation(api.photos.assets.favorite, { photoIds: ids, favorite: true })),
      ]);
    };

    const asked = () =>
      inOrder(
        [
          [...sixteen, stranger.photoId],
          [stranger.photoId, ...sixteen],
          [stranger.photoId, ...seventeen],
          [...seventeen, stranger.photoId],
        ],
        answers,
      );

    const there = await asked();

    expect(there).toEqual([
      every("not_found", 4),
      every("not_found", 4),
      every("not_found", 4),
      every("invalid_args", 4),
    ]);

    await removeAccount(admin, stranger.owner);

    expect(await asked()).toEqual(there);
    expect(
      await refusal(
        client.mutation(api.photos.assets.favorite, { photoIds: sixteen, favorite: true }),
      ),
    ).toBe("accepted");
  });

  it("leaves a kid their own vault, and only the libraries an admin allowed them", async () => {
    if (stack === undefined) return;
    const admin = await sharedAdmin(stack);
    const { owner: kid, photoId } = await vaultWithPhoto(stack, "vault-own-kid");

    const [allowed, hidden] = await Promise.all([
      makeLibrary(stack, admin, `Allowed ${unique()}`),
      makeLibrary(stack, admin, `Hidden ${unique()}`),
    ]);

    const [allowedPhotos, hiddenPhotos] = await Promise.all([
      addPhotos(stack, allowed, [{ name: "a", takenAt: JULY - 1000 }]),
      addPhotos(stack, hidden, [{ name: "b", takenAt: JULY - 2000 }]),
    ]);

    await share(admin, allowed, { kind: "user", userId: kid.userId }, "view");
    await share(admin, hidden, { kind: "user", userId: kid.userId }, "view");
    await admin.signedIn.client.mutation(api.core.restrictions.set, {
      userId: kid.userId,
      restrictions: {
        maxMovieAge: null,
        hideUnrated: false,
        hideExplicitMusic: false,
        libraries: [allowed],
      },
    });

    expect(idsOf(await timelinePage(kid.signedIn))).toEqual([photoId, ...allowedPhotos]);

    expect(
      await Promise.all(
        hiddenPhotos.map(async (id) =>
          refusal(kid.signedIn.client.query(api.photos.assets.get, { photoId: id })),
        ),
      ),
    ).toEqual(["not_found"]);
  });

  it("shows a shared library to view and favorite, and lets no one change its photos", async () => {
    if (stack === undefined) return;
    const admin = await sharedAdmin(stack);
    const viewer = await member(stack, "library-viewer");
    const libraryId = await makeLibrary(stack, admin, `Shared ${unique()}`);
    const photoIds = [...(await addPhotos(stack, libraryId, [{ name: "a", takenAt: JULY }]))];

    expect(idsOf(await timelinePage(viewer.signedIn))).toEqual([]);

    await share(admin, libraryId, { kind: "user", userId: viewer.userId }, "view");

    expect(idsOf(await timelinePage(viewer.signedIn))).toEqual(photoIds);
    expect(
      await refusal(viewer.signedIn.client.mutation(api.photos.assets.trash, { photoIds })),
    ).toBe("forbidden");
    expect(
      await refusal(admin.signedIn.client.mutation(api.photos.assets.trash, { photoIds })),
    ).toBe("forbidden");
    expect(
      await refusal(
        admin.signedIn.client.mutation(api.photos.assets.archive, { photoIds, archived: true }),
      ),
    ).toBe("forbidden");

    await viewer.signedIn.client.mutation(api.photos.assets.favorite, { photoIds, favorite: true });

    expect((await timelinePage(viewer.signedIn)).page.map((photo) => photo.favorite)).toEqual([
      true,
    ]);
    expect(
      (await timelinePage(admin.signedIn, { place: libraryId })).page.map(
        (photo) => photo.favorite,
      ),
    ).toEqual([false]);
  });

  it("gives an API key only the scopes it holds", async () => {
    if (stack === undefined) return;
    const { owner, photoId, vaultId } = await vaultWithPhoto(stack, "vault-keys");

    const [reads, plays, edits, music] = await Promise.all([
      keyFor(stack, owner, ["photos:read"]),
      keyFor(stack, owner, ["photos:play"]),
      keyFor(stack, owner, ["photos:edit"]),
      keyFor(stack, owner, ["music:read"]),
    ]);

    const photoIds = [photoId];

    const triesOf = ({ client }: SignedIn) =>
      Promise.all([
        refusal(client.query(api.photos.assets.get, { photoId })),
        refusal(client.query(api.photos.vault.get, {})),
        refusal(client.mutation(api.photos.assets.favorite, { photoIds, favorite: true })),
        refusal(client.mutation(api.photos.assets.archive, { photoIds, archived: true })),
      ]);

    expect(await triesOf(reads)).toEqual(["accepted", "accepted", "forbidden", "forbidden"]);
    expect(await triesOf(plays)).toEqual(["forbidden", "forbidden", "accepted", "forbidden"]);
    expect(await triesOf(edits)).toEqual(["forbidden", "forbidden", "forbidden", "accepted"]);
    expect(await answersAbout(music, { photoId, vaultId })).toEqual(every("forbidden"));
  });

  it("refuses a tile on a shared device its own person's vault", async () => {
    if (stack === undefined) return;
    const listed = listings();
    const admin = await sharedAdmin(stack);
    const mine = await vaultWithPhoto(stack, "vault-tile");

    try {
      await listed.adult(mine.owner);

      const device = await sharedDevice(stack, admin);

      const tile = await openTile(stack, device, mine.owner.userId, {
        kind: "password",
        by: mine.owner.userId,
        password: mine.owner.person.password,
      });

      const { scopes } = await tile.client.query(api.core.auth.sessions.current, {});

      expect(scopes).toContain("music:read");
      expect(scopes.filter((scope) => scope.startsWith("photos:"))).toEqual([]);
      expect(await answersAbout(tile, mine)).toEqual(every("forbidden"));
      expect(await refusal(tile.client.query(api.photos.vault.get, {}))).toBe("forbidden");
      expect(
        await refusal(
          tile.client.query(api.photos.favorites.list, {
            paginationOpts: { numItems: 10, cursor: null },
          }),
        ),
      ).toBe("forbidden");
    } finally {
      await listed.clear();
    }
  });

  it("refuses a guest, the media server, and a suspended owner", async () => {
    if (stack === undefined) return;
    const admin = await sharedAdmin(stack);
    const mine = await vaultWithPhoto(stack, "vault-suspended");

    const films = await seedLibrary(stack, mine.owner, {
      name: `Films ${unique()}`,
      kind: "movies",
      items: [movie("Shared film", 7)],
    });

    const [titleId] = films.itemIds;

    if (titleId === undefined) throw new Error("seed made no title");

    await admin.signedIn.client.mutation(api.core.guests.allow, {
      userId: mine.owner.userId,
      allowed: true,
    });

    const guest = await guestOf(stack, mine.owner, {
      domain: "movies",
      ref: { type: "title", id: titleId },
    });

    expect(await answersAbout(guest.signedIn, mine)).toEqual(every("forbidden"));

    expect(
      await refusal(
        runServer(stack, api.photos.assets.get, { photoId: mine.photoId }, Schema.Unknown),
      ),
    ).toBe("forbidden");
    expect(
      await refusal(
        runServer(stack, api.photos.assets.trash, { photoIds: [mine.photoId] }, Schema.Unknown),
      ),
    ).toBe("forbidden");

    await admin.signedIn.client.mutation(api.core.accounts.users.suspend, {
      userId: mine.owner.userId,
    });

    expect(await answersAbout(mine.owner.signedIn, mine)).toEqual(every("unauthenticated"));
    expect(
      await runFunction(
        stack,
        internal.photos.probe.shelfOf,
        { photoId: mine.photoId },
        Schema.NullOr(Schema.String),
      ),
    ).toBe("timeline");
  });
});
