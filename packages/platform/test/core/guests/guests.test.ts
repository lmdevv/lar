import { createHash, randomBytes } from "node:crypto";

import { ConvexHttpClient } from "convex/browser";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import type { DomainItem } from "../../../commands/access";
import { api, internal } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import { GUESTS_PER_LINK_MAX } from "../../../convex/core/guests/model";
import { inOrder } from "../../../convex/core/lib/inOrder";
import { BLOCKED_MAX, MEMBERS_MAX, PRESENT_MS } from "../../../convex/core/together/model";
import { insertByHand, patchByHand, runFunction } from "../../admin";
import { member } from "../../devices";
import { allPages } from "../../pages";
import type { Member } from "../../devices";
import { GUEST_ADDRESS, guestsOn, makeLink, openLink, setGuestAddress } from "../../guests";
import {
  movie,
  openTitle,
  seedLibrary,
  share,
  show,
  visibleLibraries,
  visibleTitles,
} from "../../probe";
import type { Session } from "../../probe";
import { importRows, newestRows } from "../../rows";
import { failureOf, refusal, signIn, unique } from "../../sign-in";
import { runServer } from "../../service";
import { coreStackFromEnvFile } from "../../stack-env";
import type { CoreStack } from "../../stack-env";
import { plantedStrangers } from "../../together";

const stack = coreStackFromEnvFile();

const DAY_MS = 24 * 60 * 60 * 1000;

const Issued = Schema.Struct({ ticket: Schema.String, expiresAt: Schema.Finite });

const Status = Schema.Union([
  Schema.Struct({ state: Schema.Literal("live"), endsAt: Schema.Finite, guest: Schema.Boolean }),
  Schema.Struct({ state: Schema.Literal("ended") }),
]);

interface Shelf {
  readonly admin: Member;
  readonly libraryId: Id<"libraries">;
  readonly shared: DomainItem;
  readonly other: DomainItem;
  readonly ids: {
    readonly shared: Id<"titles">;
    readonly other: Id<"titles">;
    readonly sharedFile: Id<"mediaFiles">;
  };
}

const movieRef = (id: Id<"titles">): DomainItem => ({
  domain: "movies",
  ref: { type: "title", id },
});

const episodeRef = (id: Id<"episodes">): DomainItem => ({
  domain: "movies",
  ref: { type: "episode", id },
});

const shelf = async (core: CoreStack): Promise<Shelf> => {
  await guestsOn(core);

  const admin = await member(core, "maker", "admin");

  const films = await seedLibrary(core, admin, {
    name: `films-${unique()}`,
    kind: "movies",
    items: [movie("shared.mkv", 0), movie("other.mkv", 0)],
  });

  const [shared, other] = films.itemIds;
  const [sharedFile] = films.fileIds;

  if (shared === undefined || other === undefined) throw new Error("seeded too few items");

  if (sharedFile === undefined) throw new Error("seeded no file");

  return {
    admin,
    libraryId: films.libraryId,
    shared: movieRef(shared),
    other: movieRef(other),
    ids: { shared, other, sharedFile },
  };
};

const play = (core: CoreStack, who: Session, item: DomainItem) =>
  runFunction(core, internal.core.ticketsProbe.play, { sessionId: who.sessionId, item }, Issued);

const statusOf = (core: CoreStack, who: Session) =>
  runServer(
    core,
    api.core.tickets.sessionStatus,
    { userId: who.userId, sessionId: who.sessionId },
    Status,
  );

const currentOf = (who: Session) => who.signedIn.client.query(api.core.guests.current, {});

const refresh = (core: CoreStack, who: Session) =>
  new ConvexHttpClient(core.url, { logger: false }).action(api.auth.signIn, {
    refreshToken: who.signedIn.refreshToken,
  });

const revokeAs = (who: Member, linkId: Id<"shareLinks">) =>
  who.signedIn.client.mutation(api.core.guests.links.revoke, { linkId });

const configureAs = (who: Member, enabled: boolean) =>
  who.signedIn.client.mutation(api.core.guests.configure, { enabled });

const allowAs = (who: Member, userId: Id<"users">, allowed: boolean) =>
  who.signedIn.client.mutation(api.core.guests.allow, { userId, allowed });

const linkRowsOf = (linkId: Id<"shareLinks">) =>
  newestRows("shareLinks", 50).filter((line) => line.includes(linkId));

const LinkRow = Schema.fromJsonString(
  Schema.Struct({ _id: Schema.String, makerGeneration: Schema.Finite, switchEpoch: Schema.Finite }),
);

describe.skipIf(stack === undefined)("guest links", { timeout: 180_000 }, () => {
  it("lets a guest in under a display name to only what the link names, at the guest address", async () => {
    if (stack === undefined) return;
    const { admin, libraryId, shared, other, ids } = await shelf(stack);
    const made = await makeLink(admin, { kind: "item", item: shared });

    expect(made.url.startsWith(`${GUEST_ADDRESS}/guest#mg_${made.linkId}.`)).toBe(true);
    expect(made.url).not.toContain("?");

    const guest = await openLink(stack, made.code, "  Sam  ");

    expect(await currentOf(guest)).toMatchObject({
      name: "Sam",
      sharedBy: admin.username,
      target: { kind: "item", item: shared },
    });

    const session = await guest.signedIn.client.query(api.core.auth.sessions.current, {});

    expect({ kind: session.kind, role: session.role, scopes: session.scopes }).toEqual({
      kind: "guest",
      role: "guest",
      scopes: ["movies:play", "music:play"],
    });

    expect((await play(stack, guest, shared)).ticket).toMatch(/^t1\./u);
    expect(await refusal(play(stack, guest, other))).toBe("not_found");
    expect(await statusOf(stack, guest)).toMatchObject({ state: "live", guest: true });
    expect(await statusOf(stack, admin)).toMatchObject({ state: "live", guest: false });

    expect(await visibleLibraries(guest)).toEqual([]);
    expect(await refusal(openTitle(stack, guest, ids.other, "play"))).toBe("not_found");
    expect(await refusal(openTitle(stack, guest, ids.shared, "view", "movies:read"))).toBe(
      "forbidden",
    );
    expect(await refusal(visibleTitles(stack, guest, libraryId))).toBe("not_found");
    expect(await refusal(guest.signedIn.client.query(api.core.libraries.get, { libraryId }))).toBe(
      "not_found",
    );
    expect(await refusal(guest.signedIn.client.query(api.core.guests.status, {}))).toBe(
      "forbidden",
    );

    const users = await admin.signedIn.client.query(api.core.accounts.users.list, {
      paginationOpts: { numItems: 1000, cursor: null },
    });

    expect(users.page.some((user) => user.userId === guest.userId)).toBe(false);
  });

  it("refuses a guest a download", async () => {
    if (stack === undefined) return;
    const { admin, shared, ids } = await shelf(stack);

    const guest = await openLink(
      stack,
      (await makeLink(admin, { kind: "item", item: shared })).code,
      "Sam",
    );

    const adding = guest.signedIn.client.mutation(api.core.downloads.add, {
      item: { kind: "file", id: ids.sharedFile },
    });

    await expect(adding).rejects.toThrow(/Guests cannot download/u);
  });

  it("makes no link while guest links are off, ends every guest, and revives nothing when turned on", async () => {
    if (stack === undefined) return;
    const { admin, shared } = await shelf(stack);
    const before = await makeLink(admin, { kind: "item", item: shared });
    const guest = await openLink(stack, before.code, "Sam");

    await configureAs(admin, false);

    try {
      expect(await refusal(makeLink(admin, { kind: "item", item: shared }))).toBe("forbidden");
      expect(await refusal(currentOf(guest))).toBe("unauthenticated");
      expect(await statusOf(stack, guest)).toEqual({ state: "ended" });
      expect(await refresh(stack, guest)).toEqual({ tokens: null });
      expect(await refusal(openLink(stack, before.code, "Kai"))).toBe("expired");
      expect((await admin.signedIn.client.query(api.core.guests.status, {})).mayShare).toBe(false);
    } finally {
      await configureAs(admin, true);
    }

    expect(await refusal(openLink(stack, before.code, "Kai"))).toBe("expired");
    expect(await refusal(currentOf(guest))).toBe("unauthenticated");

    const after = await makeLink(admin, { kind: "item", item: shared });

    expect((await currentOf(await openLink(stack, after.code, "Kai")))?.name).toBe("Kai");
  });

  it("takes the guest address from the install alone, and clearing it ends every link", async () => {
    if (stack === undefined) return;
    const { admin, shared } = await shelf(stack);
    const before = await makeLink(admin, { kind: "item", item: shared });
    const guest = await openLink(stack, before.code, "Sam");
    const status = () => admin.signedIn.client.query(api.core.guests.status, {});

    await setGuestAddress(stack, `${GUEST_ADDRESS}/`);

    expect(await status()).toEqual({ enabled: true, address: GUEST_ADDRESS, mayShare: true });
    expect((await currentOf(guest))?.name).toBe("Sam");

    expect(await refusal(setGuestAddress(stack, `${GUEST_ADDRESS}/guest`))).toBe("invalid_args");
    expect((await status()).address).toBe(GUEST_ADDRESS);

    await setGuestAddress(stack, null);

    try {
      expect(await status()).toEqual({ enabled: false, address: null, mayShare: false });
      expect(await refusal(currentOf(guest))).toBe("unauthenticated");
      expect(await refusal(openLink(stack, before.code, "Kai"))).toBe("expired");
      expect(await refusal(configureAs(admin, true))).toBe("conflict");
      expect((await status()).enabled).toBe(false);
    } finally {
      await guestsOn(stack);
    }

    expect(await refusal(openLink(stack, before.code, "Kai"))).toBe("expired");

    const after = await makeLink(admin, { kind: "item", item: shared });

    expect(after.url.startsWith(`${GUEST_ADDRESS}/guest#`)).toBe(true);
    expect((await currentOf(await openLink(stack, after.code, "Kai")))?.name).toBe("Kai");
  });

  it("lets a member share only once an admin allows it, and stopping them ends their links for good", async () => {
    if (stack === undefined) return;
    const { admin, libraryId, shared } = await shelf(stack);
    const maya = await member(stack, "maya");

    await share(admin, libraryId, { kind: "user", userId: maya.userId }, "view");

    expect((await maya.signedIn.client.query(api.core.guests.status, {})).mayShare).toBe(false);
    expect(await refusal(makeLink(maya, { kind: "item", item: shared }))).toBe("forbidden");

    await allowAs(admin, maya.userId, true);

    const made = await makeLink(maya, { kind: "item", item: shared });
    const guest = await openLink(stack, made.code, "Sam");

    expect(await refusal(allowAs(admin, admin.userId, true))).toBe("forbidden");

    await allowAs(admin, maya.userId, false);

    expect(await refusal(maya.signedIn.client.query(api.core.guests.status, {}))).toBe(
      "unauthenticated",
    );
    expect(await refusal(currentOf(guest))).toBe("unauthenticated");
    expect(await refresh(stack, guest)).toEqual({ tokens: null });
    expect(await refusal(openLink(stack, made.code, "Kai"))).toBe("expired");

    await allowAs(admin, maya.userId, true);

    expect(await refusal(openLink(stack, made.code, "Kai"))).toBe("expired");
  });

  it("ends a maker's links when the maker signs out everywhere", async () => {
    if (stack === undefined) return;
    const { admin, libraryId, shared } = await shelf(stack);
    const maya = await member(stack, "maya");

    await share(admin, libraryId, { kind: "user", userId: maya.userId }, "view");
    await allowAs(admin, maya.userId, true);

    const made = await makeLink(maya, { kind: "item", item: shared });
    const guest = await openLink(stack, made.code, "Sam");

    await maya.signedIn.client.mutation(api.core.auth.sessions.endAll, { keepCurrent: false });

    expect(await refresh(stack, guest)).toEqual({ tokens: null });

    expect(await refusal(openLink(stack, made.code, "Sam"))).toBe("expired");
  });

  it("opens a revoked link for no one and signs its guests out at once", async () => {
    if (stack === undefined) return;
    const { admin, libraryId, shared } = await shelf(stack);
    const maya = await member(stack, "maya");

    await share(admin, libraryId, { kind: "user", userId: maya.userId }, "view");
    await allowAs(admin, maya.userId, true);

    const mine = await makeLink(maya, { kind: "item", item: shared });
    const guest = await openLink(stack, mine.code, "Sam");
    const stranger = await member(stack, "stranger");

    expect(await refusal(revokeAs(stranger, mine.linkId))).toBe("not_found");

    await revokeAs(maya, mine.linkId);
    await revokeAs(maya, mine.linkId);

    expect(await refusal(openLink(stack, mine.code, "Kai"))).toBe("expired");
    expect(await refusal(currentOf(guest))).toBe("unauthenticated");
    expect(await statusOf(stack, guest)).toEqual({ state: "ended" });
    expect(await refresh(stack, guest)).toEqual({ tokens: null });

    const theirs = await makeLink(maya, { kind: "item", item: shared });

    await revokeAs(admin, theirs.linkId);

    expect(await refusal(openLink(stack, theirs.code, "Kai"))).toBe("expired");
  });

  it.each(["link", "session"] as const)(
    "refuses refresh after the guest's %s expires",
    async (expired) => {
      if (stack === undefined) return;
      const { admin, shared } = await shelf(stack);
      const made = await makeLink(admin, { kind: "item", item: shared });
      const guest = await openLink(stack, made.code, "Sam");

      expect((await refresh(stack, guest)).tokens).not.toBeNull();

      if (expired === "link") {
        await patchByHand(stack, "shareLinks", [made.linkId], { expiresAt: Date.now() - 1000 });
      } else {
        await patchByHand(stack, "authSessions", [guest.sessionId], {
          expirationTime: Date.now() - 1000,
        });
      }

      expect(await refusal(currentOf(guest))).toBe("unauthenticated");
      expect(await refresh(stack, guest)).toEqual({ tokens: null });
    },
  );

  it("ends a guest's session on the server once the link runs out", async () => {
    if (stack === undefined) return;
    const { admin, shared } = await shelf(stack);
    const made = await makeLink(admin, { kind: "item", item: shared });

    await patchByHand(stack, "shareLinks", [made.linkId], { expiresAt: Date.now() + 3000 });

    const guest = await openLink(stack, made.code, "Sam");

    const sessionRow = () =>
      newestRows("authSessions", 500).some((line) => line.includes(guest.sessionId));

    expect(sessionRow()).toBe(true);
    await expect.poll(sessionRow, { timeout: 30_000, interval: 1000 }).toBe(false);
    expect(await refresh(stack, guest)).toEqual({ tokens: null });
  });

  it("leaves a guest whose time has not run out, and anyone who is not a guest", async () => {
    if (stack === undefined) return;
    const { admin, shared } = await shelf(stack);
    const made = await makeLink(admin, { kind: "item", item: shared });
    const guest = await openLink(stack, made.code, "Sam");
    const sessions = [guest.sessionId, admin.sessionId];

    await patchByHand(stack, "authSessions", [admin.sessionId], {
      expirationTime: Date.now() - 1000,
    });

    await Promise.all(
      sessions.map((sessionId) =>
        runFunction(stack, internal.core.sessions.expireGuest, { sessionId }, Schema.Null),
      ),
    );

    const rows = newestRows("authSessions", 500);

    expect(sessions.filter((id) => rows.some((line) => line.includes(id)))).toEqual(sessions);
  });

  it("opens an expired link for no one, and makes links that last 7 days unless asked", async () => {
    if (stack === undefined) return;
    const { admin, shared } = await shelf(stack);
    const before = Date.now();
    const made = await makeLink(admin, { kind: "item", item: shared });

    const week = await admin.signedIn.client.query(api.core.guests.links.list, {
      whose: "mine",
      paginationOpts: { numItems: 5, cursor: null },
    });

    const listed = week.page.find((link) => link.linkId === made.linkId);

    expect(((listed?.expiresAt ?? 0) - before) / DAY_MS).toBeCloseTo(7, 2);
    expect(await refusal(makeLink(admin, { kind: "item", item: shared }, 31))).toBe("invalid_args");

    const [stored] = linkRowsOf(made.linkId).map((line) => Schema.decodeSync(LinkRow)(line));
    const secret = randomBytes(32).toString("base64url");

    if (stored === undefined) throw new Error("the link row was not found");

    importRows("shareLinks", [
      {
        secretHash: createHash("sha256").update(secret).digest("hex"),
        maker: admin.userId,
        makerGeneration: stored.makerGeneration,
        switchEpoch: stored.switchEpoch,
        target: { kind: "item", item: shared },
        expiresAt: Date.now() - 1000,
        revokedAt: null,
      },
    ]);

    const planted = newestRows("shareLinks", 50).find((line) =>
      line.includes(createHash("sha256").update(secret).digest("hex")),
    );

    const plantedId = planted === undefined ? "missing" : Schema.decodeSync(LinkRow)(planted)._id;

    expect(await refusal(openLink(stack, `mg_${plantedId}.${secret}`, "Sam"))).toBe("expired");
  });

  it("rate-limits a link to 30 guests an hour, counting only guests who got in", async () => {
    if (stack === undefined) return;
    const { admin, shared } = await shelf(stack);
    const made = await makeLink(admin, { kind: "item", item: shared });
    const wrong = `mg_${made.linkId}.${randomBytes(32).toString("base64url")}`;

    expect(await refusal(openLink(stack, wrong, "Mallory"))).toBe("expired");

    const answers = await inOrder(
      Array.from({ length: 31 }, (_, index) => `Guest ${index}`),
      async (name) => refusal(openLink(stack, made.code, name)),
    );

    expect(answers.filter((answer) => answer === "accepted")).toHaveLength(30);
    expect(answers.filter((answer) => answer === "rate_limited")).toHaveLength(1);
  });

  it("answers a full link's dead code like any other dead code", async () => {
    if (stack === undefined) return;
    const { admin, shared } = await shelf(stack);
    const made = await makeLink(admin, { kind: "item", item: shared });

    importRows(
      "users",
      Array.from({ length: GUESTS_PER_LINK_MAX }, (_, index) => ({
        kind: "person" as const,
        role: "guest" as const,
        username: `Planted ${index}`,
        usernameKey: `~${made.linkId}.${index + 1}`,
        link: made.linkId,
        sessionGeneration: 0,
        keyGeneration: 0,
      })),
    );

    expect(await refusal(openLink(stack, made.code, "Sam"))).toBe("conflict");

    await revokeAs(admin, made.linkId);

    expect(await refusal(openLink(stack, made.code, "Sam"))).toBe("expired");
  });

  it("shows a link's activity to its maker and admins, and what it names only to its maker", async () => {
    if (stack === undefined) return;
    const { admin, libraryId, shared } = await shelf(stack);
    const maya = await member(stack, "maya");

    await share(admin, libraryId, { kind: "user", userId: maya.userId }, "view");
    await allowAs(admin, maya.userId, true);

    const made = await makeLink(maya, { kind: "item", item: shared });

    await openLink(stack, made.code, "Sam");
    await openLink(stack, made.code, "Grandma Jo");

    const opens = await admin.signedIn.client.query(api.core.guests.links.activity, {
      linkId: made.linkId,
      paginationOpts: { numItems: 10, cursor: null },
    });

    expect(opens.page.map((open) => open.name)).toEqual(["Sam", "Grandma Jo"]);

    const everyone = await admin.signedIn.client.query(api.core.guests.links.list, {
      whose: "everyone",
      paginationOpts: { numItems: 50, cursor: null },
    });

    expect(everyone.page.find((link) => link.linkId === made.linkId)).toMatchObject({
      madeBy: maya.username,
      kind: "item",
      domain: "movies",
      target: null,
      state: "open",
    });

    const mine = await maya.signedIn.client.query(api.core.guests.links.list, {
      whose: "mine",
      paginationOpts: { numItems: 50, cursor: null },
    });

    expect(mine.page.find((link) => link.linkId === made.linkId)?.target).toEqual({
      kind: "item",
      item: shared,
    });

    const stranger = await member(stack, "stranger");

    expect(
      await refusal(
        stranger.signedIn.client.query(api.core.guests.links.activity, {
          linkId: made.linkId,
          paginationOpts: { numItems: 10, cursor: null },
        }),
      ),
    ).toBe("not_found");
    expect(
      await refusal(
        stranger.signedIn.client.query(api.core.guests.links.list, {
          whose: "everyone",
          paginationOpts: { numItems: 10, cursor: null },
        }),
      ),
    ).toBe("forbidden");
  });

  it("pages only this maker's links for the exact target without changing unfiltered listing", async () => {
    if (stack === undefined) return;
    const { admin, libraryId, shared, other } = await shelf(stack);
    const maya = await member(stack, "filtered-maker");
    await share(admin, libraryId, { kind: "user", userId: maya.userId }, "view");
    await allowAs(admin, maya.userId, true);
    const target = { kind: "item", item: shared } as const;
    const first = await makeLink(maya, target);
    const unrelated = await makeLink(maya, { kind: "item", item: other });
    const second = await makeLink(maya, target);
    const stranger = await makeLink(admin, target);
    const third = await makeLink(maya, target);

    const pages = await allPages(
      (paginationOpts) =>
        maya.signedIn.client.query(api.core.guests.links.list, {
          whose: "mine",
          target,
          paginationOpts,
        }),
      1,
    );

    expect(pages.length).toBeGreaterThanOrEqual(3);
    const rows = pages.flatMap((page) => page.page);
    expect(
      rows.every(
        (row) =>
          row.madeBy === maya.username &&
          row.target?.kind === "item" &&
          row.target.item.ref.id === shared.ref.id,
      ),
    ).toBe(true);
    const ids = rows.map((row) => row.linkId);
    expect(ids).toEqual([third.linkId, second.linkId, first.linkId]);
    expect(ids.includes(stranger.linkId)).toBe(false);
    expect(ids.includes(unrelated.linkId)).toBe(false);

    const unfiltered = await maya.signedIn.client.query(api.core.guests.links.list, {
      whose: "mine",
      paginationOpts: { numItems: 10, cursor: null },
    });

    expect(unfiltered.page.map((row) => row.linkId)).toEqual([
      third.linkId,
      second.linkId,
      unrelated.linkId,
      first.linkId,
    ]);
  });

  it("seats a session link's guests under the join setting, and revoking it takes them out", async () => {
    if (stack === undefined) return;
    const { admin: host, shared } = await shelf(stack);

    await host.signedIn.client.action(api.core.together.create, { item: shared });

    try {
      const made = await makeLink(host, { kind: "session", domain: "movies" });
      const guest = await openLink(stack, made.code, "Sam");
      const view = await guest.signedIn.client.query(api.core.together.get, { domain: "movies" });

      expect(view?.state).toBe("joined");

      if (view?.state !== "joined") return;

      expect(view.item).toEqual(shared);
      expect(view.members.find((row) => row.userId === guest.userId)).toMatchObject({
        username: "Sam",
        role: "guest",
        linkGuest: true,
      });
      expect(view.members.find((row) => row.userId === host.userId)?.linkGuest).toBe(false);
      expect((await play(stack, guest, shared)).ticket).toMatch(/^t1\./u);

      const pause = { domain: "movies", op: { kind: "pause" } } as const;

      expect(await refusal(guest.signedIn.client.mutation(api.core.together.control, pause))).toBe(
        "forbidden",
      );

      await host.signedIn.client.mutation(api.core.together.configure, {
        domain: "movies",
        join: "approval",
        control: true,
        add: true,
      });

      await guest.signedIn.client.mutation(api.core.together.control, pause);

      expect(
        await refusal(guest.signedIn.client.mutation(api.core.together.add, { item: shared })),
      ).toBe("forbidden");

      const waiting = await openLink(stack, made.code, "Kai");

      expect(
        (await waiting.signedIn.client.query(api.core.together.get, { domain: "movies" }))?.state,
      ).toBe("pending");

      await host.signedIn.client.mutation(api.core.together.configure, {
        domain: "movies",
        join: "locked",
        control: true,
        add: true,
      });

      expect(await refusal(openLink(stack, made.code, "Lee"))).toBe("forbidden");

      await revokeAs(host, made.linkId);

      expect(await refresh(stack, guest)).toEqual({ tokens: null });
      expect(await refresh(stack, waiting)).toEqual({ tokens: null });

      const after = await host.signedIn.client.query(api.core.together.get, { domain: "movies" });

      expect(after?.state === "joined" ? after.members.map((row) => row.userId) : []).toEqual([
        host.userId,
      ]);
      expect(after?.state === "joined" ? after.pending : null).toEqual([]);
    } finally {
      await host.signedIn.client.mutation(api.core.together.leave, { domain: "movies" });
    }
  });

  it("names to a session link's guest the episodes the session covers, and no others", async () => {
    if (stack === undefined) return;
    const { admin: host } = await shelf(stack);

    const shows = await seedLibrary(stack, host, {
      name: `shows-${unique()}`,
      kind: "movies",
      items: [show("pioneer", 0, 3)],
    });

    const [pioneer] = shows.itemIds;
    const [first, second, third] = shows.episodeIds[0] ?? [];

    if (pioneer === undefined || first === undefined || second === undefined) {
      throw new Error("seeded too few episodes");
    }

    if (third === undefined) throw new Error("seeded too few episodes");

    await host.signedIn.client.action(api.core.together.create, { item: episodeRef(first) });

    try {
      const made = await makeLink(host, { kind: "session", domain: "movies" });
      const guest = await openLink(stack, made.code, "Sam");

      const named = (episodeId: Id<"episodes">) =>
        guest.signedIn.client.query(api.movies.titles.episode, { episodeId });

      expect(await named(first)).toMatchObject({ id: first, titleId: pioneer, episodeNumber: 1 });
      expect(await refusal(named(second))).toBe("not_found");

      await host.signedIn.client.mutation(api.core.together.add, { item: episodeRef(second) });

      expect(await named(second)).toMatchObject({ id: second, titleId: pioneer });
      expect(await refusal(named(third))).toBe("not_found");
      expect(
        await refusal(guest.signedIn.client.query(api.movies.titles.get, { titleId: pioneer })),
      ).toBe("forbidden");
    } finally {
      await host.signedIn.client.mutation(api.core.together.leave, { domain: "movies" });
    }
  });

  it("frees a seat once its guest's link stops holding and the guest goes quiet", async () => {
    if (stack === undefined) return;
    const { admin: host, shared } = await shelf(stack);

    await host.signedIn.client.action(api.core.together.create, { item: shared });

    try {
      const made = await makeLink(host, { kind: "session", domain: "movies" });
      const guest = await openLink(stack, made.code, "Sam");

      await configureAs(host, false);
      await configureAs(host, true);
      await runFunction(
        stack,
        internal.core.together.presence.sweep,
        { asOf: Date.now() + PRESENT_MS + 1000 },
        Schema.Null,
      );

      const after = await host.signedIn.client.query(api.core.together.get, { domain: "movies" });

      expect(after?.state === "joined" ? after.members.map((row) => row.userId) : null).toEqual([
        host.userId,
      ]);
      expect(await refusal(currentOf(guest))).toBe("unauthenticated");
    } finally {
      await host.signedIn.client.mutation(api.core.together.leave, { domain: "movies" });
    }
  });

  it("keeps no seat for a guest who went quiet before their link stopped holding", async () => {
    if (stack === undefined) return;
    const { admin: host, shared } = await shelf(stack);

    const { sessionId } = await host.signedIn.client.action(api.core.together.create, {
      item: shared,
    });

    try {
      const gone = await openLink(
        stack,
        (await makeLink(host, { kind: "session", domain: "movies" })).code,
        "Sam",
      );

      await runFunction(
        stack,
        internal.core.together.presence.sweep,
        { asOf: Date.now() + PRESENT_MS + 1000 },
        Schema.Null,
      );
      await configureAs(host, false);
      await configureAs(host, true);

      // With the host and the quiet guest's row, these fill the session.
      await insertByHand(
        stack,
        "togetherMembers",
        plantedStrangers(MEMBERS_MAX - 2).map((userId) => ({
          sessionId,
          userId,
          domain: "movies" as const,
          state: "joined" as const,
          awaySince: null,
        })),
      );

      const { code } = await makeLink(host, { kind: "session", domain: "movies" });

      const answers = await inOrder([0, 1], async (index) =>
        refusal(openLink(stack, code, `Guest ${index}`)),
      );

      expect(answers).toEqual(["accepted", "conflict"]);

      const after = await host.signedIn.client.query(api.core.together.get, { domain: "movies" });
      const seated = after?.state === "joined" ? after.members.map((row) => row.userId) : [];

      expect(seated).toHaveLength(MEMBERS_MAX);
      expect(seated).not.toContain(gone.userId);
    } finally {
      await host.signedIn.client.mutation(api.core.together.leave, { domain: "movies" });
    }
  });

  it("refuses a household person's join link to a guest", async () => {
    if (stack === undefined) return;
    const { admin, shared } = await shelf(stack);

    const guest = await openLink(
      stack,
      (await makeLink(admin, { kind: "item", item: shared })).code,
      "Sam",
    );

    const host = await member(stack, "host");

    const films = await seedLibrary(stack, host, {
      name: `own-${unique()}`,
      kind: "movies",
      items: [movie("own.mkv", 0)],
    });

    const [own] = films.itemIds;

    if (own === undefined) throw new Error("seeded no item");

    const { link } = await host.signedIn.client.action(api.core.together.create, {
      item: movieRef(own),
    });

    expect(
      await refusal(
        guest.signedIn.client.mutation(api.core.together.join, { domain: "movies", link }),
      ),
    ).toBe("forbidden");
  });

  it("tells an API key it cannot share, since only a signed-in person makes links", async () => {
    if (stack === undefined) return;
    const { admin, shared } = await shelf(stack);

    const { key } = await admin.signedIn.client.action(api.core.auth.apiKeys.create, {
      name: "agent",
      scopes: ["account", "movies:play"],
    });

    const agent = await signIn(stack, "apiKey", { key });

    expect((await admin.signedIn.client.query(api.core.guests.status, {})).mayShare).toBe(true);
    expect((await agent.client.query(api.core.guests.status, {})).mayShare).toBe(false);
    expect(
      await refusal(
        agent.client.action(api.core.guests.links.create, {
          target: { kind: "item", item: shared },
        }),
      ),
    ).toBe("forbidden");
  });

  it("tells someone still waiting to join that only the host shares the session", async () => {
    if (stack === undefined) return;
    const { admin: host, libraryId, shared } = await shelf(stack);
    const aide = await member(stack, "aide", "admin");

    await share(host, libraryId, { kind: "user", userId: aide.userId }, "view");

    const { link } = await host.signedIn.client.action(api.core.together.create, {
      item: shared,
      join: "approval",
    });

    try {
      expect(
        await aide.signedIn.client.mutation(api.core.together.join, { domain: "movies", link }),
      ).toEqual({ state: "pending" });
      expect(await failureOf(makeLink(aide, { kind: "session", domain: "movies" }))).toEqual({
        code: "forbidden",
        message: "Only the host can share a group session",
      });
    } finally {
      await host.signedIn.client.mutation(api.core.together.leave, { domain: "movies" });
    }
  });

  it("removes a link's guest without spending one of the session's turned-away places", async () => {
    if (stack === undefined) return;
    const { admin: host, shared } = await shelf(stack);

    await host.signedIn.client.action(api.core.together.create, { item: shared });

    try {
      const block = (userId: Id<"users">) =>
        host.signedIn.client.action(api.core.together.block, { domain: "movies", userId });

      await inOrder(plantedStrangers(BLOCKED_MAX), block);

      const made = await makeLink(host, { kind: "session", domain: "movies" });
      const guest = await openLink(stack, made.code, "Sam");

      expect(await refusal(block(guest.userId))).toBe("accepted");

      const after = await host.signedIn.client.query(api.core.together.get, { domain: "movies" });

      expect(after?.state === "joined" ? after.members.map((row) => row.userId) : null).toEqual([
        host.userId,
      ]);
    } finally {
      await host.signedIn.client.mutation(api.core.together.leave, { domain: "movies" });
    }
  });
});
