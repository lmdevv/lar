import { ConvexHttpClient } from "convex/browser";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import { roleScopes } from "../../../commands/scopes";
import { api, internal } from "../../../convex/_generated/api";
import { inOrder } from "../../../convex/core/lib/inOrder";
import { runFunction } from "../../admin";
import { claimOwner, createPerson, refusal, signIn, signInAs, unique } from "../../sign-in";
import type { SignedIn } from "../../sign-in";
import { coreStackFromEnvFile } from "../../stack-env";

const stack = coreStackFromEnvFile();

const whoIs = (signedIn: SignedIn) => signedIn.client.query(api.core.auth.sessions.current, {});

describe.skipIf(stack === undefined)("the owner", { timeout: 120_000 }, () => {
  it("is made exactly once, however many setups race", async () => {
    if (stack === undefined) return;

    const racers = Array.from({ length: 5 }, () => ({
      username: `racer-${unique()}`,
      password: `password-${unique()}`,
    }));

    const outcomes = await Promise.all(
      racers.map(async (racer) => refusal(signIn(stack, "setup", racer))),
    );

    expect(outcomes.filter((outcome) => outcome === "accepted").length).toBeLessThanOrEqual(1);
    expect(outcomes.every((outcome) => outcome === "accepted" || outcome === "conflict")).toBe(
      true,
    );

    const refused = racers.filter((_racer, index) => outcomes[index] === "conflict");

    expect(
      await Promise.all(refused.map(async (racer) => refusal(signInAs(stack, racer)))),
    ).toEqual(refused.map(() => "unauthenticated"));

    expect(
      await new ConvexHttpClient(stack.url, { logger: false }).query(api.core.server.info, {}),
    ).toMatchObject({ hasOwner: true });
  });

  it("is an admin who holds every scope", async () => {
    if (stack === undefined) return;
    const { signedIn } = await claimOwner(stack);

    expect(await whoIs(signedIn)).toMatchObject({ role: "owner", scopes: roleScopes.owner });
  });

  it("cannot be demoted or sent a reset link or sign-in invite by any admin, or by themselves", async () => {
    if (stack === undefined) return;
    const { signedIn: owner } = await claimOwner(stack);
    const admin = await signInAs(stack, await createPerson(stack, "admin", "admin"));
    const { userId } = await whoIs(owner);

    expect(
      await refusal(
        admin.client.mutation(api.core.accounts.users.setRole, { userId, role: "member" }),
      ),
    ).toBe("forbidden");
    expect(
      await refusal(admin.client.action(api.core.accounts.resetLinks.create, { userId })),
    ).toBe("forbidden");
    expect(
      await refusal(admin.client.action(api.core.accounts.invites.createSignIn, { userId })),
    ).toBe("forbidden");
    expect(
      await refusal(
        owner.client.mutation(api.core.accounts.users.setRole, { userId, role: "admin" }),
      ),
    ).toBe("forbidden");
    expect(await whoIs(owner)).toMatchObject({ role: "owner" });
  });

  it("hands ownership over only by the owner's own call, and whole", async () => {
    if (stack === undefined) return;
    const { signedIn: owner } = await claimOwner(stack);
    const ownerId = (await whoIs(owner)).userId;
    const admin = await signInAs(stack, await createPerson(stack, "admin", "admin"));
    const heir = await signInAs(stack, await createPerson(stack, "heir"));
    const heirId = (await whoIs(heir)).userId;

    const { code } = await admin.client.action(api.core.accounts.resetLinks.create, {
      userId: heirId,
    });

    const signInInvite = await admin.client.action(api.core.accounts.invites.createSignIn, {
      userId: heirId,
    });

    expect(
      await refusal(
        admin.client.mutation(api.core.accounts.users.handOverOwnership, { userId: heirId }),
      ),
    ).toBe("forbidden");

    await owner.client.mutation(api.core.accounts.users.handOverOwnership, { userId: heirId });

    expect(await whoIs(heir)).toMatchObject({ role: "owner", scopes: roleScopes.owner });
    expect(await whoIs(owner)).toMatchObject({ role: "admin", scopes: roleScopes.admin });
    expect(await refusal(signIn(stack, "reset", { code, password: `password-${unique()}` }))).toBe(
      "expired",
    );
    expect(await refusal(signIn(stack, "invite", { code: signInInvite.code }))).toBe("expired");
    expect(
      await refusal(
        owner.client.mutation(api.core.accounts.users.handOverOwnership, { userId: heirId }),
      ),
    ).toBe("forbidden");

    await heir.client.mutation(api.core.accounts.users.handOverOwnership, { userId: ownerId });

    expect(await whoIs(owner)).toMatchObject({ role: "owner" });
    expect(await whoIs(heir)).toMatchObject({ role: "admin" });
  });

  it("gets back in from the server host, which ends every session and key and the lockout", async () => {
    if (stack === undefined) return;
    const { person, signedIn: owner } = await claimOwner(stack);

    const { key } = await owner.client.action(api.core.auth.apiKeys.create, {
      name: "script",
      scopes: ["account"],
    });

    const keyed = await signIn(stack, "apiKey", { key });

    const wrong = await inOrder(
      Array.from({ length: 10 }, (_try, index) => index),
      async () =>
        refusal(
          signIn(stack, "password", { username: person.username, password: "wrong-password" }),
        ),
    );

    expect(wrong).toEqual(Array.from({ length: 10 }, () => "unauthenticated"));
    expect(await refusal(signInAs(stack, person))).toBe("rate_limited");

    const password = `password-${unique()}`;

    expect(
      await runFunction(
        stack,
        internal.core.accounts.host.resetPassword,
        { password },
        Schema.Struct({ username: Schema.String }),
      ),
    ).toEqual({ username: person.username });

    expect(await refusal(whoIs(owner))).toBe("unauthenticated");
    expect(await refusal(whoIs(keyed))).toBe("unauthenticated");
    expect(await refusal(signIn(stack, "apiKey", { key }))).toBe("unauthenticated");
    expect(await refusal(signInAs(stack, person))).toBe("unauthenticated");
    expect(await whoIs(await signInAs(stack, { ...person, password }))).toMatchObject({
      username: person.username,
      role: "owner",
    });
  });

  it("protects ownership and privileged admins, and lets only the owner suspend, reactivate, or delete an admin", async () => {
    if (stack === undefined) return;
    const { person: ownerCreds, signedIn: owner } = await claimOwner(stack);
    const ownerId = (await whoIs(owner)).userId;

    const peerAdminCreds = await createPerson(stack, "peer-admin", "admin");
    const peerAdmin = await signInAs(stack, peerAdminCreds);

    const targetAdminCreds = await createPerson(stack, "target-admin", "admin");
    const targetAdmin = await signInAs(stack, targetAdminCreds);
    const targetAdminId = (await whoIs(targetAdmin)).userId;

    const bystanderCreds = await createPerson(stack, "bystander", "member");
    const bystander = await signInAs(stack, bystanderCreds);
    const bystanderId = (await whoIs(bystander)).userId;

    // Owner cannot suspend or delete themselves.
    expect(
      await refusal(owner.client.mutation(api.core.accounts.users.suspend, { userId: ownerId })),
    ).toBe("forbidden");
    expect(
      await refusal(
        owner.client.mutation(api.core.accounts.users.remove, {
          userId: ownerId,
          confirmUsername: ownerCreds.username,
        }),
      ),
    ).toBe("forbidden");

    // Admin cannot demote, suspend, reactivate, or delete the owner or another admin.
    expect(
      await refusal(
        peerAdmin.client.mutation(api.core.accounts.users.setRole, {
          userId: targetAdminId,
          role: "member",
        }),
      ),
    ).toBe("forbidden");
    expect(
      await refusal(
        peerAdmin.client.mutation(api.core.accounts.users.suspend, { userId: ownerId }),
      ),
    ).toBe("forbidden");
    expect(
      await refusal(
        peerAdmin.client.mutation(api.core.accounts.users.remove, {
          userId: ownerId,
          confirmUsername: ownerCreds.username,
        }),
      ),
    ).toBe("forbidden");
    expect(
      await refusal(
        peerAdmin.client.mutation(api.core.accounts.users.suspend, { userId: targetAdminId }),
      ),
    ).toBe("forbidden");
    expect(
      await refusal(
        peerAdmin.client.mutation(api.core.accounts.users.remove, {
          userId: targetAdminId,
          confirmUsername: targetAdminCreds.username,
        }),
      ),
    ).toBe("forbidden");

    // Target admin creates a library (sole manager) and shares it with bystander.
    const { libraryId } = await targetAdmin.client.mutation(api.core.libraries.create, {
      name: `admin-lib-${unique()}`,
      kind: "movies",
      folders: [`/tmp/lar-owner-lifecycle-${unique()}`],
    });

    await targetAdmin.client.mutation(api.core.permissions.grants.set, {
      resource: { type: "library", id: libraryId },
      principal: { kind: "user", userId: bystanderId },
      level: "view",
    });

    // Owner suspends target admin -> target admin loses access immediately; peer admin cannot reactivate or demote.
    await owner.client.mutation(api.core.accounts.users.suspend, { userId: targetAdminId });

    expect(await refusal(whoIs(targetAdmin))).toBe("unauthenticated");
    expect(await refusal(signInAs(stack, targetAdminCreds))).toBe("forbidden");
    expect(
      await refusal(
        peerAdmin.client.mutation(api.core.accounts.users.reactivate, { userId: targetAdminId }),
      ),
    ).toBe("forbidden");
    expect(
      await refusal(
        peerAdmin.client.mutation(api.core.accounts.users.setRole, {
          userId: targetAdminId,
          role: "member",
        }),
      ),
    ).toBe("forbidden");
    expect(
      await refusal(
        owner.client.mutation(api.core.accounts.users.handOverOwnership, {
          userId: targetAdminId,
        }),
      ),
    ).toBe("forbidden");

    // Owner reactivates target admin -> fresh sign-in works, old session stays dead.
    await owner.client.mutation(api.core.accounts.users.reactivate, { userId: targetAdminId });

    expect(await refusal(whoIs(targetAdmin))).toBe("unauthenticated");
    const targetAdminFresh = await signInAs(stack, targetAdminCreds);

    expect(await whoIs(targetAdminFresh)).toMatchObject({
      userId: targetAdminId,
      role: "admin",
    });

    // Target admin creates a household-shared playlist with a suspended collaborator to verify owner fallback.
    const suspendedCollabCreds = await createPerson(stack, "susp-collab", "member");
    const suspendedCollab = await signInAs(stack, suspendedCollabCreds);
    const suspendedCollabId = (await whoIs(suspendedCollab)).userId;

    const { playlistId: householdPlaylistId } = await targetAdminFresh.client.mutation(
      api.music.playlists.create,
      { name: "Household Fallback Playlist" },
    );

    await targetAdminFresh.client.mutation(api.music.playlists.share, {
      playlistId: householdPlaylistId,
      userId: suspendedCollabId,
      role: "collaborator",
    });
    await targetAdminFresh.client.mutation(api.core.permissions.grants.set, {
      resource: { type: "playlist", id: householdPlaylistId },
      principal: { kind: "household" },
      level: "view",
    });
    await owner.client.mutation(api.core.accounts.users.suspend, { userId: suspendedCollabId });

    // Owner permanently deletes target admin -> sole-managed library and household playlist transfer to owner; bystander keeps access.
    const { deletionId } = await owner.client.mutation(api.core.accounts.users.remove, {
      userId: targetAdminId,
      confirmUsername: targetAdminCreds.username,
    });

    expect(await refusal(whoIs(targetAdminFresh))).toBe("unauthenticated");

    await expect
      .poll(async () => {
        const status = await owner.client.query(api.core.accounts.users.deletionStatus, {
          deletionId,
        });

        return status.stage;
      })
      .toBe("done");

    const ownerLibrary = await owner.client.query(api.core.libraries.get, { libraryId });
    const bystanderLibrary = await bystander.client.query(api.core.libraries.get, { libraryId });

    const ownerPlaylist = await owner.client.query(api.music.playlists.get, {
      playlistId: householdPlaylistId,
    });

    expect(ownerLibrary.level).toBe("manage");
    expect(bystanderLibrary.level).toBe("view");
    expect(ownerPlaylist.access).toBe("owner");
    expect(ownerPlaylist.owner?.id).toBe(ownerId);

    // Clean up the test library.
    await owner.client.mutation(api.core.libraries.remove, { libraryId });
  });
});
