import { loadPassKeys, PASS_PARAM } from "@lar-media/contracts/sign-in";
import type { PassDoor, SignInProvider } from "@lar-media/contracts/sign-in";
import { ConvexHttpClient } from "convex/browser";
import { afterAll, describe, expect, it } from "vitest";

import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import { sharedAdmin } from "../../devices";
import { GUEST_ADDRESS, setGuestAddress } from "../../guests";
import {
  createPerson,
  failureOf,
  newClientAddress,
  refusal,
  signIn,
  signInAs,
} from "../../sign-in";
import type { SignedIn } from "../../sign-in";
import { coreStackFromEnvFile } from "../../stack-env";
import type { CoreStack } from "../../stack-env";
import { deploymentTicketKeysText } from "../../ticket-keys";

const stack = coreStackFromEnvFile();

/** A well-formed key the core never issued. */
const MADE_UP = ["mk_", "nosuchrow", ".", "abcdefghijklmnopqrstuvwx"].join("");

const Tokens = { token: "", refreshToken: "" };

/**
 * Sends a sign-in straight to `auth:signIn` with a pass the server signed for `door`, as `/mcp`
 * redeems a key for the client that sent it there. Answers the session it opened.
 */
const signInAt = async (
  core: CoreStack,
  door: PassDoor,
  provider: SignInProvider,
  params: Readonly<Record<string, string>>,
): Promise<SignedIn> => {
  const loaded = await loadPassKeys(deploymentTicketKeysText());

  if (!loaded.ok) throw new Error(`Unusable keys: ${loaded.error.problem}`);

  const pass = await loaded.value.sign({
    provider,
    params,
    address: newClientAddress(),
    door,
    now: Date.now(),
  });

  const { tokens } = await new ConvexHttpClient(core.url, { logger: false }).action(
    api.auth.signIn,
    { provider, params: { ...params, [PASS_PARAM]: pass } },
  );

  const { token, refreshToken } = tokens ?? Tokens;
  const client = new ConvexHttpClient(core.url, { logger: false });

  client.setAuth(token);

  return { client, token, refreshToken };
};

/** A key `owner` makes, always for the household's door alone. */
const keyOf = async (owner: SignedIn, name: string) =>
  owner.client.action(api.core.auth.apiKeys.create, { name, scopes: ["movies:read"] });

/** The owner's key named `name` as `core.auth.apiKeys.list` shows it. */
const listed = async (owner: SignedIn, name: string) => {
  const { page } = await owner.client.query(api.core.auth.apiKeys.list, {
    paginationOpts: { numItems: 50, cursor: null },
  });

  return page.find((key) => key.name === name);
};

/** `owner` switches the key `keyId` to the internet or off it. */
const switchKey = (owner: SignedIn, keyId: Id<"apiKeys">, internet: boolean) =>
  owner.client.mutation(api.core.auth.apiKeys.setInternet, { keyId, internet });

/** The admin turns agents from the internet on or off. */
const allowAgents = async (core: CoreStack, internet: boolean) =>
  (await sharedAdmin(core)).signedIn.client.mutation(api.core.server.agents.configure, {
    internet,
  });

/** The owner's live sign-ins of the key named `name`. */
const keySessions = async (owner: SignedIn, name: string): Promise<number> => {
  const { page } = await owner.client.query(api.core.auth.sessions.list, {
    paginationOpts: { numItems: 100, cursor: null },
  });

  return page.filter((session) => session.kind === "apiKey" && session.name === name).length;
};

describe.skipIf(stack === undefined)("API keys from the internet", { timeout: 120_000 }, () => {
  afterAll(async () => {
    if (stack === undefined) return;
    const admin = await sharedAdmin(stack);

    await setGuestAddress(stack, GUEST_ADDRESS);
    await admin.signedIn.client.mutation(api.core.server.agents.configure, { internet: false });
  });

  it("refuses every provider but guests and API keys at the guest door, a right password too", async () => {
    if (stack === undefined) return;
    const person = await createPerson(stack, "door");
    const params = { username: person.username, password: person.password };

    expect(await failureOf(signInAt(stack, "guest", "password", params))).toEqual({
      code: "forbidden",
      message: "Sign in through the server: the core takes sign-ins only from its sign-in route",
    });
    expect(await refusal(signInAt(stack, "household", "password", params))).toBe("accepted");
  });

  it("redeems a key at the guest door only while its switch and the admin's setting are on, and refuses it as a made-up key otherwise", async () => {
    if (stack === undefined) return;
    const owner = await signInAs(stack, await createPerson(stack, "internet"));
    const plain = (await keyOf(owner, "plain")).key;
    const open = await keyOf(owner, "open");

    await setGuestAddress(stack, GUEST_ADDRESS);
    await allowAgents(stack, true);
    await switchKey(owner, open.keyId, true);
    await allowAgents(stack, false);

    const stranger = await failureOf(signInAt(stack, "guest", "apiKey", { key: MADE_UP }));

    expect(stranger.code).toBe("unauthenticated");
    expect(await failureOf(signInAt(stack, "guest", "apiKey", { key: open.key }))).toEqual(
      stranger,
    );

    // Turning the setting off ended the switch: on again, the key stays off until switched again.
    await allowAgents(stack, true);
    expect(await failureOf(signInAt(stack, "guest", "apiKey", { key: open.key }))).toEqual(
      stranger,
    );
    expect(await listed(owner, "open")).toMatchObject({ internet: false, lastUsedAt: null });
    await switchKey(owner, open.keyId, true);

    expect(await failureOf(signInAt(stack, "guest", "apiKey", { key: plain }))).toEqual(stranger);

    // Refused at the guest door, the plain key never signed in: no session and no last use.
    expect(await listed(owner, "plain")).toMatchObject({ internet: false, lastUsedAt: null });
    expect(await keySessions(owner, "plain")).toBe(0);

    const outside = await signInAt(stack, "guest", "apiKey", { key: open.key });

    expect(await outside.client.query(api.core.auth.sessions.current, {})).toMatchObject({
      kind: "apiKey",
      internet: true,
    });
    expect(await listed(owner, "open")).toMatchObject({ internet: true });
    expect((await listed(owner, "open"))?.lastUsedAt).not.toBeNull();

    // At home both keys sign in as before, the switch aside.
    const home = await signIn(stack, "apiKey", { key: plain });

    expect(await home.client.query(api.core.auth.sessions.current, {})).toMatchObject({
      kind: "apiKey",
      internet: false,
    });
  });

  it("tells every request of a key's session whether it may still be used from the internet", async () => {
    if (stack === undefined) return;
    const owner = await signInAs(stack, await createPerson(stack, "turned"));
    const { key, keyId } = await keyOf(owner, "agent");

    await setGuestAddress(stack, GUEST_ADDRESS);
    await allowAgents(stack, true);
    await switchKey(owner, keyId, true);

    const outside = await signInAt(stack, "guest", "apiKey", { key });

    const internet = async () =>
      (await outside.client.query(api.core.auth.sessions.current, {})).internet;

    expect(await internet()).toBe(true);

    await switchKey(owner, keyId, false);
    expect(await internet()).toBe(false);
    expect(await listed(owner, "agent")).toMatchObject({ internet: false });

    await switchKey(owner, keyId, true);
    expect(await internet()).toBe(true);

    // Off ends the switch for good: on again, the key stays off until its owner switches it again.
    await allowAgents(stack, false);
    expect(await internet()).toBe(false);
    await allowAgents(stack, true);
    expect(await internet()).toBe(false);
    expect(await listed(owner, "agent")).toMatchObject({ internet: false });
    await switchKey(owner, keyId, true);
    expect(await internet()).toBe(true);

    // An install that loses its guest address loses the setting with it, and every switch, for good.
    await setGuestAddress(stack, null);
    expect(await internet()).toBe(false);
    await setGuestAddress(stack, GUEST_ADDRESS);
    expect(await internet()).toBe(false);
    await allowAgents(stack, true);
    expect(await internet()).toBe(false);
    await allowAgents(stack, false);
    expect(await owner.client.query(api.core.server.agents.status, {})).toEqual({
      internet: false,
      address: GUEST_ADDRESS,
    });
  });

  it("lets only an admin's own sign-in turn the setting on, and only with a guest address", async () => {
    if (stack === undefined) return;
    const admin = await sharedAdmin(stack);
    const member = await signInAs(stack, await createPerson(stack, "member"));

    const adminKey = await admin.signedIn.client.action(api.core.auth.apiKeys.create, {
      name: "admin agent",
      scopes: ["admin"],
    });

    const asKey = await signIn(stack, "apiKey", { key: adminKey.key });

    await setGuestAddress(stack, GUEST_ADDRESS);

    expect(
      await refusal(member.client.mutation(api.core.server.agents.configure, { internet: true })),
    ).toBe("forbidden");
    expect(
      await refusal(asKey.client.mutation(api.core.server.agents.configure, { internet: true })),
    ).toBe("forbidden");

    await setGuestAddress(stack, null);

    expect(
      await refusal(
        admin.signedIn.client.mutation(api.core.server.agents.configure, { internet: true }),
      ),
    ).toBe("conflict");
    expect(await member.client.query(api.core.server.agents.status, {})).toEqual({
      internet: false,
      address: null,
    });

    await setGuestAddress(stack, GUEST_ADDRESS);
  });

  it("refuses to switch a key on while agents from the internet are off, saying why", async () => {
    if (stack === undefined) return;
    const owner = await signInAs(stack, await createPerson(stack, "early"));
    const { keyId } = await keyOf(owner, "early");

    await setGuestAddress(stack, GUEST_ADDRESS);
    await allowAgents(stack, false);

    expect(await failureOf(switchKey(owner, keyId, true))).toEqual({
      code: "conflict",
      message:
        "Agents from the internet are off; an admin turns them on in Admin, Guests, then switch the key on",
    });

    // Turning the setting on afterwards revives nothing: the refused switch was never set.
    await allowAgents(stack, true);
    expect(await listed(owner, "early")).toMatchObject({ internet: false });
    await allowAgents(stack, false);
  });

  it("switches only the caller's own keys, and never from a key's session", async () => {
    if (stack === undefined) return;
    const owner = await signInAs(stack, await createPerson(stack, "owner"));
    const other = await signInAs(stack, await createPerson(stack, "other"));
    const { key, keyId } = await keyOf(owner, "mine");

    await setGuestAddress(stack, GUEST_ADDRESS);
    await allowAgents(stack, true);

    const accountKey = await owner.client.action(api.core.auth.apiKeys.create, {
      name: "account agent",
      scopes: ["account"],
    });

    const asKey = await signIn(stack, "apiKey", { key: accountKey.key });

    expect(
      await refusal(
        other.client.mutation(api.core.auth.apiKeys.setInternet, { keyId, internet: true }),
      ),
    ).toBe("not_found");
    expect(
      await refusal(
        asKey.client.mutation(api.core.auth.apiKeys.setInternet, { keyId, internet: true }),
      ),
    ).toBe("forbidden");
    expect(await listed(owner, "mine")).toMatchObject({ internet: false });
    expect(key).toMatch(/^mk_/u);
    await allowAgents(stack, false);
  });
});
