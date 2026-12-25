import { createHash } from "node:crypto";

import { ConvexHttpClient } from "convex/browser";
import type { FunctionReturnType } from "convex/server";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import { roleScopes } from "../../../commands/scopes";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import { importRows, newestRows } from "../../rows";
import { claimOwner, createPerson, refusal, signIn, signInAs, unique } from "../../sign-in";
import type { SignedIn } from "../../sign-in";
import { coreStackFromEnvFile } from "../../stack-env";
import type { CoreStack } from "../../stack-env";

const stack = coreStackFromEnvFile();

const MINUTE_MS = 60 * 1000;

const DAY_MS = 24 * 60 * MINUTE_MS;

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

const storedFields = {
  _id: Schema.String,
  _creationTime: Schema.Finite,
  secretHash: Schema.String,
  invitedBy: Schema.String,
  inviterSessionGeneration: Schema.Finite,
  expiresAt: Schema.Finite,
};

const StoredInvite = Schema.Union([
  Schema.Struct({ ...storedFields, role: Schema.Literals(["admin", "member"]) }),
  Schema.Struct({ ...storedFields, userId: Schema.String, userSessionGeneration: Schema.Finite }),
]);

const storedInvites = () =>
  newestRows("invites").map((line) => ({
    line,
    invite: Schema.decodeUnknownSync(StoredInvite)(JSON.parse(line), {
      onExcessProperty: "error",
    }),
  }));

const secretOf = (code: string): string => code.slice(code.indexOf(".") + 1);

const signInAdmin = async (core: CoreStack): Promise<SignedIn> =>
  signInAs(core, await createPerson(core, "admin", "admin"));

const newcomer = () => ({ username: `new-${unique()}`, password: `password-${unique()}` });

const anonymous = (core: CoreStack) => new ConvexHttpClient(core.url, { logger: false });

const whoIs = (signedIn: SignedIn) => signedIn.client.query(api.core.auth.sessions.current, {});

const lookUp = (core: CoreStack, code: string) =>
  anonymous(core).query(api.core.accounts.invites.lookup, { code });

const signInInviteFor = async (maker: SignedIn, person: SignedIn) =>
  maker.client.action(api.core.accounts.invites.createSignIn, {
    userId: (await whoIs(person)).userId,
  });

const redeem = (core: CoreStack, code: string) => signIn(core, "invite", { code });

type ListedInvite = FunctionReturnType<typeof api.core.accounts.invites.list>["page"][number];

const listedInvite = async (
  admin: SignedIn,
  inviteId: Id<"invites">,
  cursor: string | null = null,
): Promise<ListedInvite | undefined> => {
  const page = await admin.client.query(api.core.accounts.invites.list, {
    paginationOpts: { numItems: 200, cursor },
  });

  const found = page.page.find((invite) => invite.inviteId === inviteId);

  if (found !== undefined || page.isDone) return found;

  return listedInvite(admin, inviteId, page.continueCursor);
};

const listsInvite = async (admin: SignedIn, inviteId: Id<"invites">): Promise<boolean> =>
  (await listedInvite(admin, inviteId)) !== undefined;

describe.skipIf(stack === undefined)("invites", { timeout: 120_000 }, () => {
  it("makes a user with the username and password they picked, signed in, in one call", async () => {
    if (stack === undefined) return;
    const admin = await signInAdmin(stack);
    const inviter = await admin.client.query(api.core.auth.sessions.current, {});
    const { code } = await admin.client.action(api.core.accounts.invites.create, {});

    expect(await lookUp(stack, code)).toMatchObject({
      kind: "join",
      role: "member",
      invitedBy: inviter.username,
    });

    const person = newcomer();
    const joined = await signIn(stack, "invite", { code, ...person });

    expect(await joined.client.query(api.core.auth.sessions.current, {})).toMatchObject({
      username: person.username,
      role: "member",
      kind: "password",
      scopes: roleScopes.member,
    });

    expect(await refusal(signInAs(stack, person))).toBe("accepted");
    expect(await refusal(signIn(stack, "invite", { code, ...newcomer() }))).toBe("expired");
    expect(await refusal(anonymous(stack).query(api.core.accounts.invites.lookup, { code }))).toBe(
      "expired",
    );
  });

  it("gives the invitee the role the invite names", async () => {
    if (stack === undefined) return;
    const admin = await signInAdmin(stack);
    const { code } = await admin.client.action(api.core.accounts.invites.create, { role: "admin" });
    const joined = await signIn(stack, "invite", { code, ...newcomer() });

    expect(await joined.client.query(api.core.auth.sessions.current, {})).toMatchObject({
      role: "admin",
      scopes: roleScopes.admin,
    });
  });

  it("stores only a hash of the code", async () => {
    if (stack === undefined) return;
    const admin = await signInAdmin(stack);
    const { inviteId, code } = await admin.client.action(api.core.accounts.invites.create, {});
    const stored = storedInvites().find(({ invite }) => invite._id === inviteId);

    expect(stored?.invite.secretHash).toBe(sha256(secretOf(code)));
    expect(stored?.line).not.toContain(secretOf(code));
  });

  it("refuses an invite that has expired", async () => {
    if (stack === undefined) return;
    const admin = await signInAdmin(stack);
    const { userId } = await admin.client.query(api.core.auth.sessions.current, {});
    const { inviteId } = await admin.client.action(api.core.accounts.invites.create, {});
    const made = storedInvites().find(({ invite }) => invite._id === inviteId);
    const secret = `expired-${unique()}-${unique()}-${unique()}`;

    expect(made).toBeDefined();

    importRows("invites", [
      {
        secretHash: sha256(secret),
        role: "member",
        invitedBy: userId,
        inviterSessionGeneration: made?.invite.inviterSessionGeneration ?? -1,
        expiresAt: Date.now() - 1000,
      },
    ]);

    const planted = storedInvites().find(({ invite }) => invite.secretHash === sha256(secret));
    const code = `mi_${planted?.invite._id ?? "missing"}.${secret}`;
    const person = newcomer();

    expect(planted).toBeDefined();
    expect(await refusal(anonymous(stack).query(api.core.accounts.invites.lookup, { code }))).toBe(
      "expired",
    );
    expect(await refusal(signIn(stack, "invite", { code, ...person }))).toBe("expired");
    expect(await refusal(signInAs(stack, person))).toBe("unauthenticated");
  });

  it("lasts the days an admin picks, from 1 to 30, and 7 by default", async () => {
    if (stack === undefined) return;
    const admin = await signInAdmin(stack);

    const lasts = async (expiresInDays?: number) => {
      const before = Date.now();

      const { expiresAt } = await admin.client.action(
        api.core.accounts.invites.create,
        expiresInDays === undefined ? {} : { expiresInDays },
      );

      return (expiresAt - before) / DAY_MS;
    };

    expect(await lasts(1)).toBeCloseTo(1, 2);
    expect(await lasts(30)).toBeCloseTo(30, 2);
    expect(await lasts()).toBeCloseTo(7, 2);

    expect(await Promise.all([0, 31, 1.5].map(async (days) => refusal(lasts(days))))).toEqual([
      "invalid_args",
      "invalid_args",
      "invalid_args",
    ]);
  });

  it("stops working when its maker is no longer an admin, or is revoked", async () => {
    if (stack === undefined) return;
    const maker = await signInAdmin(stack);
    const { signedIn: owner } = await claimOwner(stack);
    const { userId } = await maker.client.query(api.core.auth.sessions.current, {});
    const demoted = await maker.client.action(api.core.accounts.invites.create, {});

    await owner.client.mutation(api.core.accounts.users.setRole, { userId, role: "member" });

    expect(await refusal(signIn(stack, "invite", { code: demoted.code, ...newcomer() }))).toBe(
      "expired",
    );
    expect(await listsInvite(owner, demoted.inviteId)).toBe(false);

    const revoked = await owner.client.action(api.core.accounts.invites.create, {});

    expect(await listsInvite(owner, revoked.inviteId)).toBe(true);

    await owner.client.mutation(api.core.accounts.invites.revoke, { inviteId: revoked.inviteId });

    expect(await listsInvite(owner, revoked.inviteId)).toBe(false);
    expect(await refusal(signIn(stack, "invite", { code: revoked.code, ...newcomer() }))).toBe(
      "expired",
    );
    expect(
      await refusal(
        owner.client.mutation(api.core.accounts.invites.revoke, { inviteId: revoked.inviteId }),
      ),
    ).toBe("not_found");
  });

  it("never works again once its maker lost admin, even after a promotion back", async () => {
    if (stack === undefined) return;
    const makerPerson = await createPerson(stack, "admin", "admin");
    const maker = await signInAs(stack, makerPerson);
    const { signedIn: owner } = await claimOwner(stack);
    const { userId } = await maker.client.query(api.core.auth.sessions.current, {});
    const kept = await maker.client.action(api.core.accounts.invites.create, { role: "admin" });

    await owner.client.mutation(api.core.accounts.users.setRole, { userId, role: "member" });
    await owner.client.mutation(api.core.accounts.users.setRole, { userId, role: "admin" });

    const promoted = await signInAs(stack, makerPerson);
    const fresh = await promoted.client.action(api.core.accounts.invites.create, {});
    const attacker = newcomer();

    expect(
      await refusal(anonymous(stack).query(api.core.accounts.invites.lookup, { code: kept.code })),
    ).toBe("expired");
    expect(await refusal(signIn(stack, "invite", { code: kept.code, ...attacker }))).toBe(
      "expired",
    );
    expect(await refusal(signInAs(stack, attacker))).toBe("unauthenticated");
    expect(await listsInvite(owner, kept.inviteId)).toBe(false);
    expect(await refusal(signIn(stack, "invite", { code: fresh.code, ...newcomer() }))).toBe(
      "accepted",
    );
  });

  it("stops working when its maker ends their other sessions", async () => {
    if (stack === undefined) return;
    const maker = await signInAdmin(stack);
    const { code, inviteId } = await maker.client.action(api.core.accounts.invites.create, {});

    await maker.client.mutation(api.core.auth.sessions.endAll, { keepCurrent: true });

    expect(await refusal(signIn(stack, "invite", { code, ...newcomer() }))).toBe("expired");
    expect(await listsInvite(maker, inviteId)).toBe(false);
  });

  it("keeps the invite when the username is taken, so the invitee can pick another", async () => {
    if (stack === undefined) return;
    const admin = await signInAdmin(stack);
    const taken = await createPerson(stack);
    const { code } = await admin.client.action(api.core.accounts.invites.create, {});

    expect(
      await refusal(
        signIn(stack, "invite", {
          code,
          username: taken.username.toUpperCase(),
          password: "x".repeat(8),
        }),
      ),
    ).toBe("conflict");
    expect(
      await refusal(
        signIn(stack, "invite", { code, username: "has space", password: "x".repeat(8) }),
      ),
    ).toBe("invalid_args");
    expect(await refusal(signIn(stack, "invite", { code, ...newcomer() }))).toBe("accepted");
  });

  it("lets only admins invite, and never with an API key", async () => {
    if (stack === undefined) return;
    const member = await signInAs(stack, await createPerson(stack));
    const admin = await signInAdmin(stack);

    const { key } = await admin.client.action(api.core.auth.apiKeys.create, {
      name: "agent",
      scopes: ["account", "admin"],
    });

    const agent = await signIn(stack, "apiKey", { key });

    expect(await refusal(member.client.action(api.core.accounts.invites.create, {}))).toBe(
      "forbidden",
    );
    expect(await refusal(agent.client.action(api.core.accounts.invites.create, {}))).toBe(
      "forbidden",
    );
    expect(
      await refusal(
        agent.client.query(api.core.accounts.invites.list, {
          paginationOpts: { numItems: 1, cursor: null },
        }),
      ),
    ).toBe("accepted");
  });
});

describe.skipIf(stack === undefined)("sign-in invites", { timeout: 120_000 }, () => {
  it("sign the person an admin made one for in once, as their password would, for 15 minutes", async () => {
    if (stack === undefined) return;
    const admin = await signInAdmin(stack);
    const person = await createPerson(stack);
    const session = await signInAs(stack, person);
    const before = Date.now();
    const { inviteId, code, expiresAt } = await signInInviteFor(admin, session);

    expect((expiresAt - before) / MINUTE_MS).toBeCloseTo(15, 1);
    expect(await lookUp(stack, code)).toStrictEqual({
      kind: "signIn",
      username: person.username,
      invitedBy: (await whoIs(admin)).username,
      expiresAt,
    });
    expect(storedInvites().find(({ invite }) => invite._id === inviteId)?.line).not.toContain(
      secretOf(code),
    );

    const signedIn = await redeem(stack, code);

    expect(await whoIs(signedIn)).toMatchObject({
      username: person.username,
      role: "member",
      kind: "password",
      scopes: roleScopes.member,
    });
    expect(
      await refusal(signedIn.client.action(api.core.devices.deviceGrants.issue, { name: "Phone" })),
    ).toBe("accepted");
    expect(await refusal(whoIs(session))).toBe("accepted");
    expect(await refusal(redeem(stack, code))).toBe("expired");
    expect(await refusal(lookUp(stack, code))).toBe("expired");
  });

  it("refuses one that has expired", async () => {
    if (stack === undefined) return;
    const admin = await signInAdmin(stack);
    const person = await signInAs(stack, await createPerson(stack));
    const { inviteId } = await signInInviteFor(admin, person);
    const made = storedInvites().find(({ invite }) => invite._id === inviteId)?.invite;
    const secret = `expired-${unique()}-${unique()}-${unique()}`;

    if (made === undefined || !("userSessionGeneration" in made)) {
      throw new Error("no sign-in invite stored");
    }

    importRows("invites", [
      {
        secretHash: sha256(secret),
        userId: (await whoIs(person)).userId,
        userSessionGeneration: made.userSessionGeneration,
        invitedBy: (await whoIs(admin)).userId,
        inviterSessionGeneration: made.inviterSessionGeneration,
        expiresAt: Date.now() - 1000,
      },
    ]);

    const planted = storedInvites().find(({ invite }) => invite.secretHash === sha256(secret));
    const code = `mi_${planted?.invite._id ?? "missing"}.${secret}`;

    expect(planted).toBeDefined();
    expect(await refusal(lookUp(stack, code))).toBe("expired");
    expect(await refusal(redeem(stack, code))).toBe("expired");
  });

  it("refuses the other kind's params, and keeps the invite", async () => {
    if (stack === undefined) return;
    const admin = await signInAdmin(stack);
    const person = await signInAs(stack, await createPerson(stack));
    const signInInvite = await signInInviteFor(admin, person);
    const joinInvite = await admin.client.action(api.core.accounts.invites.create, {});

    expect(await refusal(signIn(stack, "invite", { code: signInInvite.code, ...newcomer() }))).toBe(
      "invalid_args",
    );
    expect(await refusal(redeem(stack, joinInvite.code))).toBe("invalid_args");
    expect(
      await refusal(
        signIn(stack, "invite", { code: joinInvite.code, username: newcomer().username }),
      ),
    ).toBe("invalid_args");
    expect(await refusal(redeem(stack, signInInvite.code))).toBe("accepted");
    expect(await refusal(signIn(stack, "invite", { code: joinInvite.code, ...newcomer() }))).toBe(
      "accepted",
    );
  });

  it("are listed with the person's username, and stop working once revoked", async () => {
    if (stack === undefined) return;
    const admin = await signInAdmin(stack);
    const person = await createPerson(stack);
    const made = await signInInviteFor(admin, await signInAs(stack, person));
    const { inviteId, code, expiresAt } = made;

    expect(await listedInvite(admin, inviteId)).toStrictEqual({
      kind: "signIn",
      inviteId,
      username: person.username,
      invitedBy: (await whoIs(admin)).username,
      expiresAt,
    });

    await admin.client.mutation(api.core.accounts.invites.revoke, { inviteId });

    expect(await listsInvite(admin, inviteId)).toBe(false);
    expect(await refusal(lookUp(stack, code))).toBe("expired");
    expect(await refusal(redeem(stack, code))).toBe("expired");
  });

  it("stop working when the person changes their password", async () => {
    if (stack === undefined) return;
    const admin = await signInAdmin(stack);
    const person = await createPerson(stack);
    const session = await signInAs(stack, person);
    const { code, inviteId } = await signInInviteFor(admin, session);

    await session.client.action(api.core.accounts.me.changePassword, {
      currentPassword: person.password,
      newPassword: `password-${unique()}`,
    });

    expect(await refusal(lookUp(stack, code))).toBe("expired");
    expect(await refusal(redeem(stack, code))).toBe("expired");
    expect(await listsInvite(admin, inviteId)).toBe(false);
  });

  it("stop working when their maker signs out everywhere", async () => {
    if (stack === undefined) return;
    const admin = await signInAdmin(stack);
    const person = await signInAs(stack, await createPerson(stack));
    const { code } = await signInInviteFor(admin, person);

    await admin.client.mutation(api.core.auth.sessions.endAll, { keepCurrent: true });

    expect(await refusal(lookUp(stack, code))).toBe("expired");
    expect(await refusal(redeem(stack, code))).toBe("expired");
  });

  it("let anyone make one for themselves, but only admins for someone else", async () => {
    if (stack === undefined) return;
    const member = await createPerson(stack);
    const memberSession = await signInAs(stack, member);
    const other = await signInAs(stack, await createPerson(stack));
    const admin = await signInAdmin(stack);
    const own = await signInInviteFor(memberSession, memberSession);

    expect(await lookUp(stack, own.code)).toMatchObject({
      kind: "signIn",
      username: member.username,
      invitedBy: member.username,
    });
    expect(await whoIs(await redeem(stack, own.code))).toMatchObject({
      username: member.username,
      kind: "password",
      scopes: roleScopes.member,
    });
    expect(await refusal(signInInviteFor(memberSession, other))).toBe("forbidden");
    expect(await refusal(signInInviteFor(memberSession, admin))).toBe("forbidden");
    expect(await refusal(signInInviteFor(admin, admin))).toBe("accepted");
    expect(await refusal(signInInviteFor(admin, await signInAdmin(stack)))).toBe("accepted");
  });

  it("are refused to API keys, and for yourself to a session holding fewer of your scopes", async () => {
    if (stack === undefined) return;
    const person = await createPerson(stack);
    const session = await signInAs(stack, person);
    const admin = await signInAdmin(stack);
    const { userId } = await whoIs(session);

    const { key } = await admin.client.action(api.core.auth.apiKeys.create, {
      name: "agent",
      scopes: ["account", "admin"],
    });

    const agent = await signIn(stack, "apiKey", { key });

    const device = async (scopes: ReadonlyArray<(typeof roleScopes.member)[number]>) => {
      const started = await anonymous(stack).action(api.core.auth.deviceCodes.start, {
        clientName: "TV",
      });

      await session.client.mutation(api.core.auth.deviceCodes.approve, {
        userCode: started.userCode,
        scopes: [...scopes],
      });

      return signIn(stack, "deviceCode", { deviceCode: started.deviceCode });
    };

    const narrower = await device(["account"]);
    const whole = await device(roleScopes.member);

    expect(await refusal(signInInviteFor(agent, session))).toBe("forbidden");
    expect(await refusal(signInInviteFor(agent, agent))).toBe("forbidden");
    expect(
      await refusal(narrower.client.action(api.core.accounts.invites.createSignIn, { userId })),
    ).toBe("forbidden");
    expect(
      await refusal(whole.client.action(api.core.accounts.invites.createSignIn, { userId })),
    ).toBe("accepted");
  });
});
