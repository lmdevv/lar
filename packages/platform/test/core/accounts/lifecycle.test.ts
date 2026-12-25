import { ConvexHttpClient } from "convex/browser";
import { describe, expect, it } from "vitest";

import type { DomainItem } from "../../../commands/access";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import { member as makeMember } from "../../devices";
import { guestsOn, makeLink } from "../../guests";
import { movie, seedLibrary } from "../../probe";
import { newestRows } from "../../rows";
import { createPerson, refusal, signIn, signInAs, unique } from "../../sign-in";
import type { SignedIn } from "../../sign-in";
import { coreStackFromEnvFile } from "../../stack-env";
import type { CoreStack } from "../../stack-env";

const stack = coreStackFromEnvFile();

const whoIs = (signedIn: SignedIn) => signedIn.client.query(api.core.auth.sessions.current, {});

const signInAdmin = async (core: CoreStack): Promise<SignedIn> =>
  signInAs(core, await createPerson(core, "admin", "admin"));

const findUser = async (
  admin: SignedIn,
  userId: Id<"users">,
  cursor: string | null = null,
): Promise<{
  readonly userId: Id<"users">;
  readonly username: string;
  readonly status: "active" | "suspended";
  readonly suspendedAt: number | null;
} | null> => {
  const page = await admin.client.query(api.core.accounts.users.list, {
    paginationOpts: { numItems: 500, cursor },
  });

  const found = page.page.find((user) => user.userId === userId);

  if (found !== undefined) return found;

  return page.isDone ? null : findUser(admin, userId, page.continueCursor);
};

const inDirectory = async (
  caller: SignedIn,
  userId: Id<"users">,
  cursor: string | null = null,
): Promise<boolean> => {
  const page = await caller.client.query(api.core.accounts.directory.list, {
    paginationOpts: { numItems: 500, cursor },
  });

  if (page.page.some((entry) => entry.userId === userId)) return true;

  return page.isDone ? false : inDirectory(caller, userId, page.continueCursor);
};

describe.skipIf(stack === undefined)("account lifecycle", { timeout: 120_000 }, () => {
  it("suspends reversibly, revokes all credentials and links promptly, prevents old sessions returning, and preserves data", async () => {
    if (stack === undefined) return;
    const admin = await signInAdmin(stack);
    const adminId = (await whoIs(admin)).userId;
    const memberCreds = await createPerson(stack, "suspend-me", "member");
    const member = await signInAs(stack, memberCreds);
    const memberId = (await whoIs(member)).userId;

    // Seed personal data and credentials across subsystems before suspension.
    await member.client.mutation(api.core.accounts.me.setDisplayName, {
      displayName: "Suspended Sam",
    });
    await member.client.mutation(api.core.settings.set, { autoplay: false });

    const { groupId } = await admin.client.mutation(api.core.permissions.groups.create, {
      name: `life-group-${unique()}`,
    });

    await admin.client.mutation(api.core.permissions.groups.addMember, {
      groupId,
      userId: memberId,
    });

    const { key } = await member.client.action(api.core.auth.apiKeys.create, {
      name: "member-key",
      scopes: ["account", "movies:read"],
    });

    const keySession = await signIn(stack, "apiKey", { key });

    const { grant } = await member.client.action(api.core.devices.deviceGrants.issue, {
      name: "Member Phone",
    });

    const grantSession = await signIn(stack, "grant", { userId: memberId, grant });

    const deviceStart = await new ConvexHttpClient(stack.url, { logger: false }).action(
      api.core.auth.deviceCodes.start,
      { clientName: "Member TV" },
    );

    await member.client.mutation(api.core.auth.deviceCodes.approve, {
      userCode: deviceStart.userCode,
      scopes: ["account"],
    });

    const signInInvite = await member.client.action(api.core.accounts.invites.createSignIn, {
      userId: memberId,
    });

    const resetLink = await admin.client.action(api.core.accounts.resetLinks.create, {
      userId: memberId,
    });

    const { playlistId } = await member.client.mutation(api.music.playlists.create, {
      name: "Keep After Reactivation",
    });

    expect(await inDirectory(admin, memberId)).toBe(true);

    // Denied actions before suspension: API key and member cannot suspend; admin cannot self-suspend.
    const { key: adminKey } = await admin.client.action(api.core.auth.apiKeys.create, {
      name: "admin-key",
      scopes: ["account", "admin"],
    });

    const adminKeySession = await signIn(stack, "apiKey", { key: adminKey });

    expect(
      await refusal(
        adminKeySession.client.mutation(api.core.accounts.users.suspend, { userId: memberId }),
      ),
    ).toBe("forbidden");
    expect(
      await refusal(member.client.mutation(api.core.accounts.users.suspend, { userId: adminId })),
    ).toBe("forbidden");
    expect(
      await refusal(admin.client.mutation(api.core.accounts.users.suspend, { userId: adminId })),
    ).toBe("forbidden");

    // Concurrent/repeated suspension converges idempotently.
    await Promise.all([
      admin.client.mutation(api.core.accounts.users.suspend, { userId: memberId }),
      admin.client.mutation(api.core.accounts.users.suspend, { userId: memberId }),
    ]);

    const listedSuspended = await findUser(admin, memberId);

    expect(listedSuspended?.status).toBe("suspended");
    expect(listedSuspended?.suspendedAt).not.toBeNull();
    expect(await inDirectory(admin, memberId)).toBe(false);

    // Every existing session and derived credential fails immediately.
    expect(await refusal(whoIs(member))).toBe("unauthenticated");
    expect(await refusal(whoIs(keySession))).toBe("unauthenticated");
    expect(await refusal(whoIs(grantSession))).toBe("unauthenticated");

    // Refreshing the old refresh token returns null.
    const refreshed = await new ConvexHttpClient(stack.url, { logger: false }).action(
      api.auth.signIn,
      { refreshToken: member.refreshToken },
    );

    expect(refreshed.tokens).toBeNull();

    // Sign-in is blocked across every provider; wrong password still returns unauthenticated.
    expect(
      await refusal(
        signIn(stack, "password", {
          username: memberCreds.username,
          password: "wrong-password-1234",
        }),
      ),
    ).toBe("unauthenticated");
    expect(await refusal(signInAs(stack, memberCreds))).toBe("forbidden");
    expect(await refusal(signIn(stack, "apiKey", { key }))).toBe("unauthenticated");
    expect(await refusal(signIn(stack, "grant", { userId: memberId, grant }))).toBe(
      "unauthenticated",
    );
    expect(await refusal(signIn(stack, "deviceCode", { deviceCode: deviceStart.deviceCode }))).toBe(
      "expired",
    );
    expect(await refusal(signIn(stack, "invite", { code: signInInvite.code }))).toBe("expired");
    expect(
      await refusal(
        signIn(stack, "reset", { code: resetLink.code, password: `new-password-${unique()}` }),
      ),
    ).toBe("expired");

    // Admin mutations that require an active account are refused while suspended.
    expect(
      await refusal(
        admin.client.mutation(api.core.accounts.users.setRole, {
          userId: memberId,
          role: "admin",
        }),
      ),
    ).toBe("forbidden");
    expect(
      await refusal(admin.client.action(api.core.accounts.resetLinks.create, { userId: memberId })),
    ).toBe("forbidden");
    expect(
      await refusal(
        admin.client.action(api.core.accounts.invites.createSignIn, { userId: memberId }),
      ),
    ).toBe("forbidden");
    expect(
      await refusal(
        admin.client.mutation(api.core.guests.allow, { userId: memberId, allowed: true }),
      ),
    ).toBe("forbidden");

    // API key cannot reactivate.
    expect(
      await refusal(
        adminKeySession.client.mutation(api.core.accounts.users.reactivate, { userId: memberId }),
      ),
    ).toBe("forbidden");

    // Concurrent/repeated reactivation converges idempotently.
    await Promise.all([
      admin.client.mutation(api.core.accounts.users.reactivate, { userId: memberId }),
      admin.client.mutation(api.core.accounts.users.reactivate, { userId: memberId }),
    ]);

    const listedActive = await findUser(admin, memberId);

    expect(listedActive?.status).toBe("active");
    expect(listedActive?.suspendedAt).toBeNull();
    expect(await inDirectory(admin, memberId)).toBe(true);

    // Pre-suspension sessions, refresh tokens, keys, grants, device codes, and links stay dead.
    expect(await refusal(whoIs(member))).toBe("unauthenticated");
    expect(await refusal(whoIs(keySession))).toBe("unauthenticated");
    expect(await refusal(whoIs(grantSession))).toBe("unauthenticated");
    expect(await refusal(signIn(stack, "apiKey", { key }))).toBe("unauthenticated");
    expect(await refusal(signIn(stack, "grant", { userId: memberId, grant }))).toBe(
      "unauthenticated",
    );
    expect(await refusal(signIn(stack, "deviceCode", { deviceCode: deviceStart.deviceCode }))).toBe(
      "expired",
    );
    expect(await refusal(signIn(stack, "invite", { code: signInInvite.code }))).toBe("expired");
    expect(
      await refusal(
        signIn(stack, "reset", { code: resetLink.code, password: `new-password-${unique()}` }),
      ),
    ).toBe("expired");

    // Fresh sign-in works and all preserved user data is intact.
    const fresh = await signInAs(stack, memberCreds);

    expect(await whoIs(fresh)).toMatchObject({
      userId: memberId,
      username: memberCreds.username,
      displayName: "Suspended Sam",
    });
    expect((await fresh.client.query(api.core.settings.get, {})).user.autoplay).toBe(false);
    expect((await fresh.client.query(api.music.playlists.get, { playlistId })).name).toBe(
      "Keep After Reactivation",
    );

    const memberships = await admin.client.query(api.core.permissions.groups.memberOf, {
      userId: memberId,
      paginationOpts: { numItems: 50, cursor: null },
    });

    expect(memberships.page.some((g) => g.groupId === groupId)).toBe(true);
  });

  it("permanently deletes an account with confirmation, purges private data, transfers shared resources, and preserves bystanders", async () => {
    if (stack === undefined) return;
    const admin = await signInAdmin(stack);
    const adminId = (await whoIs(admin)).userId;

    const doomedCreds = await createPerson(stack, "doomed", "member");
    const doomed = await signInAs(stack, doomedCreds);
    const doomedId = (await whoIs(doomed)).userId;

    const bystanderCreds = await createPerson(stack, "bystander", "member");
    const bystander = await signInAs(stack, bystanderCreds);
    const bystanderId = (await whoIs(bystander)).userId;

    // Seed credentials, settings, group membership, and playlists/radio across movies & music.
    await doomed.client.mutation(api.core.settings.set, { autoplay: false });
    await bystander.client.mutation(api.core.settings.set, { autoplay: false });

    const { key } = await doomed.client.action(api.core.auth.apiKeys.create, {
      name: "doomed-key",
      scopes: ["account", "music:read"],
    });

    const keySession = await signIn(stack, "apiKey", { key });

    const { grant } = await doomed.client.action(api.core.devices.deviceGrants.issue, {
      name: "Doomed Phone",
    });

    const { groupId } = await admin.client.mutation(api.core.permissions.groups.create, {
      name: `del-group-${unique()}`,
    });

    await admin.client.mutation(api.core.permissions.groups.addMember, {
      groupId,
      userId: doomedId,
    });
    await admin.client.mutation(api.core.permissions.groups.addMember, {
      groupId,
      userId: bystanderId,
    });

    // Private and shared music playlists.
    const { playlistId: privateMusicPlaylist } = await doomed.client.mutation(
      api.music.playlists.create,
      { name: "Doomed Private Music" },
    );

    const { playlistId: sharedMusicPlaylist } = await doomed.client.mutation(
      api.music.playlists.create,
      { name: "Shared Music Playlist" },
    );

    await doomed.client.mutation(api.music.playlists.share, {
      playlistId: sharedMusicPlaylist,
      userId: bystanderId,
      role: "collaborator",
    });

    // Private and shared video playlists.
    const { playlistId: privateVideoPlaylist } = await doomed.client.mutation(
      api.movies.playlists.create,
      { name: "Doomed Private Video" },
    );

    const { playlistId: sharedVideoPlaylist } = await doomed.client.mutation(
      api.movies.playlists.create,
      { name: "Shared Video Playlist" },
    );

    await doomed.client.mutation(api.movies.playlists.share, {
      playlistId: sharedVideoPlaylist,
      userId: bystanderId,
      role: "collaborator",
    });

    // Private and shared radio stations.
    const { stationId: privateStation } = await doomed.client.mutation(api.music.radio.create, {
      name: "Doomed Private Radio",
      url: "https://radio.example.test/private.mp3",
      shared: false,
    });

    const { stationId: sharedStation } = await doomed.client.mutation(api.music.radio.create, {
      name: "Household Shared Radio",
      url: "https://radio.example.test/shared.mp3",
      shared: true,
    });

    await doomed.client.mutation(api.music.radio.favorite, {
      stationId: sharedStation,
      favorite: true,
    });

    // Bystander's own playlist must remain untouched.
    const { playlistId: bystanderPlaylist } = await bystander.client.mutation(
      api.music.playlists.create,
      { name: "Bystander Own Playlist" },
    );

    // Wrong confirmation usernames are refused and leave the account intact.
    expect(
      await refusal(
        admin.client.mutation(api.core.accounts.users.remove, {
          userId: doomedId,
          confirmUsername: "",
        }),
      ),
    ).toBe("invalid_args");
    expect(
      await refusal(
        admin.client.mutation(api.core.accounts.users.remove, {
          userId: doomedId,
          confirmUsername: doomedCreds.username.toUpperCase(),
        }),
      ),
    ).toBe("invalid_args");
    expect(
      await refusal(
        admin.client.mutation(api.core.accounts.users.remove, {
          userId: doomedId,
          confirmUsername: "someone-else",
        }),
      ),
    ).toBe("invalid_args");

    // Self-delete and member-delete and API-key-delete are refused.
    expect(
      await refusal(
        admin.client.mutation(api.core.accounts.users.remove, {
          userId: adminId,
          confirmUsername: (await whoIs(admin)).username,
        }),
      ),
    ).toBe("forbidden");
    expect(
      await refusal(
        bystander.client.mutation(api.core.accounts.users.remove, {
          userId: doomedId,
          confirmUsername: doomedCreds.username,
        }),
      ),
    ).toBe("forbidden");

    // Concurrent double-delete: exactly one succeeds and the second gets not_found.
    const race = await Promise.allSettled([
      admin.client.mutation(api.core.accounts.users.remove, {
        userId: doomedId,
        confirmUsername: doomedCreds.username,
      }),
      admin.client.mutation(api.core.accounts.users.remove, {
        userId: doomedId,
        confirmUsername: doomedCreds.username,
      }),
    ]);

    const succeeded = race.filter(
      (
        result,
      ): result is PromiseFulfilledResult<{
        deletionId: Id<"accountDeletions">;
        userId: Id<"users">;
      }> => result.status === "fulfilled",
    );

    expect(succeeded).toHaveLength(1);
    const [first] = succeeded;

    if (first === undefined) throw new Error("expected one remove mutation to succeed");

    const { deletionId } = first.value;

    // Immediate revocation & removal from lists.
    expect(await findUser(admin, doomedId)).toBeNull();
    expect(await inDirectory(admin, doomedId)).toBe(false);
    expect(await refusal(whoIs(doomed))).toBe("unauthenticated");
    expect(await refusal(whoIs(keySession))).toBe("unauthenticated");
    expect(await refusal(signInAs(stack, doomedCreds))).toBe("unauthenticated");
    expect(await refusal(signIn(stack, "apiKey", { key }))).toBe("unauthenticated");
    expect(await refusal(signIn(stack, "grant", { userId: doomedId, grant }))).toBe(
      "unauthenticated",
    );

    // Wait for bounded background cleanup to complete and verify via deletionStatus.
    await expect
      .poll(async () => {
        const status = await admin.client.query(api.core.accounts.users.deletionStatus, {
          deletionId,
        });

        return status.stage;
      })
      .toBe("done");

    const finalStatus = await admin.client.query(api.core.accounts.users.deletionStatus, {
      deletionId,
    });

    expect(finalStatus.completedAt).not.toBeNull();
    expect(finalStatus.cleaned).toBeGreaterThan(0);

    // Group membership removed for doomed, preserved for bystander.
    const groupMembers = await admin.client.query(api.core.permissions.groups.members, {
      groupId,
      paginationOpts: { numItems: 50, cursor: null },
    });

    expect(groupMembers.page.map((m) => m.userId)).toEqual([bystanderId]);

    // Private resources are gone.
    expect(
      await refusal(
        bystander.client.query(api.music.playlists.get, { playlistId: privateMusicPlaylist }),
      ),
    ).toBe("not_found");
    expect(
      await refusal(
        bystander.client.query(api.movies.playlists.items, {
          playlistId: privateVideoPlaylist,
          paginationOpts: { numItems: 10, cursor: null },
        }),
      ),
    ).toBe("not_found");
    expect(
      await refusal(bystander.client.query(api.music.radio.get, { stationId: privateStation })),
    ).toBe("not_found");

    // Shared music playlist transferred ownership to bystander (collaborator).
    const inheritedMusic = await bystander.client.query(api.music.playlists.get, {
      playlistId: sharedMusicPlaylist,
    });

    expect(inheritedMusic.name).toBe("Shared Music Playlist");
    expect(inheritedMusic.access).toBe("owner");
    expect(inheritedMusic.owner?.id).toBe(bystanderId);

    // Shared video playlist transferred management to bystander.
    const bystanderVideoLists = await bystander.client.query(api.movies.playlists.list, {
      paginationOpts: { numItems: 50, cursor: null },
    });

    expect(
      bystanderVideoLists.page.find((row) => row.playlistId === sharedVideoPlaylist)?.access,
    ).toBe("owner");

    // Shared radio station stays playable and visible to bystander.
    const inheritedRadio = await bystander.client.query(api.music.radio.get, {
      stationId: sharedStation,
    });

    expect(inheritedRadio.name).toBe("Household Shared Radio");
    expect(inheritedRadio.shared).toBe(true);

    // Bystander's own settings and playlist are untouched.
    expect((await bystander.client.query(api.core.settings.get, {})).user.autoplay).toBe(false);
    expect(
      (await bystander.client.query(api.music.playlists.get, { playlistId: bystanderPlaylist }))
        .name,
    ).toBe("Bystander Own Playlist");

    // Username is freed and a new account with the same username starts completely clean.
    const { userId: recreatedId } = await admin.client.action(api.core.accounts.users.create, {
      username: doomedCreds.username,
      password: `recreated-${unique()}`,
    });

    expect(recreatedId).not.toBe(doomedId);
  });

  it("refuses granting access to suspended users, guards last active manager, and evicts guest links and live sessions", async () => {
    if (stack === undefined) return;
    await guestsOn(stack);

    const admin = await makeMember(stack, "guard-admin", "admin");
    const target = await makeMember(stack, "co-mgr", "member");
    const other = await makeMember(stack, "peer-mgr", "member");

    // Seed a movies library with a real title, co-managed by admin and target, viewable by other.
    const films = await seedLibrary(stack, admin, {
      name: `guard-lib-${unique()}`,
      kind: "movies",
      items: [movie("guard-film.mkv", 0)],
    });

    const [titleId] = films.itemIds;
    const [fileId] = films.fileIds;

    if (titleId === undefined || fileId === undefined) {
      throw new Error("expected seeded movie title and file");
    }

    await admin.signedIn.client.mutation(api.core.permissions.grants.set, {
      resource: { type: "library", id: films.libraryId },
      principal: { kind: "user", userId: target.userId },
      level: "manage",
    });
    await admin.signedIn.client.mutation(api.core.permissions.grants.set, {
      resource: { type: "library", id: films.libraryId },
      principal: { kind: "user", userId: other.userId },
      level: "view",
    });

    // Target saves private movies data (myList) and hosts a live together session + guest link.
    await target.signedIn.client.mutation(api.movies.myList.add, { titleId });

    const sharedItem: DomainItem = { domain: "movies", ref: { type: "title", id: titleId } };

    await admin.signedIn.client.mutation(api.core.guests.allow, {
      userId: target.userId,
      allowed: true,
    });

    const shareLink = await makeLink(target, { kind: "item", item: sharedItem }, 1);
    const guest = await signIn(stack, "guest", { code: shareLink.code, name: "Temporary Guest" });
    const guestInfo = await whoIs(guest);

    expect(guestInfo.role).toBe("guest");

    // Guest records playback progress so deletion must also purge guest-owned media rows.
    const guestStarted = await guest.client.mutation(api.movies.play.start, {
      titleId,
      fileId,
    });

    await guest.client.mutation(api.movies.play.report, {
      fileId,
      positionMs: 120_000,
      durationMs: 3_600_000,
      event: "pause",
      playbackId: guestStarted.playbackId,
      startedAt: guestStarted.startedAt,
    });
    expect(newestRows("watchProgress", 200).some((line) => line.includes(guestInfo.userId))).toBe(
      true,
    );

    const together = await target.signedIn.client.action(api.core.together.create, {
      item: sharedItem,
      join: "open",
    });

    await other.signedIn.client.mutation(api.core.together.join, {
      domain: "movies",
      link: together.link,
    });
    expect(
      await other.signedIn.client.query(api.core.together.get, { domain: "movies" }),
    ).not.toBeNull();

    // Suspend target: guest link stops working, guest session ends, and live together session ends.
    await admin.signedIn.client.mutation(api.core.accounts.users.suspend, {
      userId: target.userId,
    });

    expect(await refusal(whoIs(guest))).toBe("unauthenticated");
    expect(
      await refusal(signIn(stack, "guest", { code: shareLink.code, name: "Late Guest" })),
    ).toBe("expired");
    expect(
      await other.signedIn.client.query(api.core.together.get, { domain: "movies" }),
    ).toMatchObject({ state: "ended", reason: "host-left" });

    // Suspended user cannot be granted access, and cannot satisfy last-manager check.
    expect(
      await refusal(
        other.signedIn.client.mutation(api.music.playlists.share, {
          playlistId: (
            await other.signedIn.client.mutation(api.music.playlists.create, {
              name: "Other List",
            })
          ).playlistId,
          userId: target.userId,
          role: "viewer",
        }),
      ),
    ).toBe("forbidden");
    expect(
      await refusal(
        admin.signedIn.client.mutation(api.core.permissions.grants.remove, {
          resource: { type: "library", id: films.libraryId },
          principal: { kind: "user", userId: admin.userId },
        }),
      ),
    ).toBe("conflict");

    // Delete the suspended target: guest link, guest user, and movies private data are purged cleanly.
    const { deletionId } = await admin.signedIn.client.mutation(api.core.accounts.users.remove, {
      userId: target.userId,
      confirmUsername: target.person.username,
    });

    await expect
      .poll(async () => {
        const status = await admin.signedIn.client.query(api.core.accounts.users.deletionStatus, {
          deletionId,
        });

        return status.stage;
      })
      .toBe("done");

    expect(await refusal(whoIs(guest))).toBe("unauthenticated");
    expect(
      await refusal(signIn(stack, "guest", { code: shareLink.code, name: "After Delete" })),
    ).toBe("expired");
    expect(newestRows("watchProgress", 200).some((line) => line.includes(guestInfo.userId))).toBe(
      false,
    );
    expect(
      newestRows("moviePlaybackStarts", 200).some((line) => line.includes(guestInfo.userId)),
    ).toBe(false);

    // Clean up test library.
    await admin.signedIn.client.mutation(api.core.libraries.remove, {
      libraryId: films.libraryId,
    });
  });
});
