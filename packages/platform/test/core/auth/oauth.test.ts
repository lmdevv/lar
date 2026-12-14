import { createHash, randomBytes } from "node:crypto";

import {
  computeS256Challenge,
  formatOAuthClientId,
  OAUTH_ACCESS_PREFIX,
  OAUTH_ACCESS_TOKEN_LIFETIME_MS,
  OAUTH_REFRESH_PREFIX,
} from "@lar-media/contracts/mcp-oauth";
import { loadPassKeys, PASS_PARAM } from "@lar-media/contracts/sign-in";
import type { PassDoor, SignInProvider } from "@lar-media/contracts/sign-in";
import { ConvexHttpClient } from "convex/browser";
import { Schema } from "effect";
import { afterAll, describe, expect, it } from "vitest";

import { api, internal } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import { runFunction } from "../../admin";
import { sharedAdmin } from "../../devices";
import { GUEST_ADDRESS, setGuestAddress } from "../../guests";
import {
  createPerson,
  failureOf,
  newClientAddress,
  refusal,
  signIn,
  signInAs,
  unique,
} from "../../sign-in";
import type { SignedIn } from "../../sign-in";
import { coreStackFromEnvFile } from "../../stack-env";
import type { CoreStack } from "../../stack-env";
import { deploymentTicketKeysText } from "../../ticket-keys";

const stack = coreStackFromEnvFile();

const HOUSEHOLD_RESOURCE = "http://household.test/mcp";

const GUEST_RESOURCE = `${GUEST_ADDRESS}/mcp`;

const CALLBACK = "http://127.0.0.1:41234/api/oauth/callback";

const sha256Hex = (value: string): string => createHash("sha256").update(value).digest("hex");

const secret = (): string => randomBytes(32).toString("base64url");

// SAFETY: a Convex id is an opaque string checked by Convex validators on every call.
const isUserId = (value: unknown): value is Id<"users"> => Schema.is(Schema.String)(value);

const UserId = Schema.declare(isUserId);

const IssuedService = Schema.Struct({ keyId: Schema.String, key: Schema.String });

const signedInService = async (core: CoreStack): Promise<SignedIn> => {
  const serviceId = await runFunction(
    core,
    internal.core.accounts.host.createService,
    { name: `oauth test service ${unique()}` },
    UserId,
  );

  const issued = await runFunction(
    core,
    internal.core.auth.apiKeys.issueServiceKey,
    { serviceId },
    IssuedService,
  );

  return signIn(core, "apiKey", { key: issued.key });
};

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

  const token = tokens?.token ?? "";
  const refreshToken = tokens?.refreshToken ?? "";
  const client = new ConvexHttpClient(core.url, { logger: false });

  client.setAuth(token);

  return { client, token, refreshToken };
};

const parseCode = (redirectUrl: string) => {
  const url = new URL(redirectUrl);
  const code = url.searchParams.get("code") ?? "";
  const state = url.searchParams.get("state");
  const withoutPrefix = code.slice("moc_".length);
  const dot = withoutPrefix.indexOf(".");

  return {
    code,
    state,
    requestId: withoutPrefix.slice(0, dot),
    codeSecret: withoutPrefix.slice(dot + 1),
  };
};

describe.skipIf(stack === undefined)("MCP OAuth core", { timeout: 120_000 }, () => {
  afterAll(async () => {
    if (stack === undefined) return;
    const admin = await sharedAdmin(stack);

    await setGuestAddress(stack, GUEST_ADDRESS);
    await admin.signedIn.client.mutation(api.core.server.agents.configure, { internet: false });
  });

  it("completes registration, explicit approval, S256 PKCE exchange, capped MCP-only redemption, refresh rotation, and revocation", async () => {
    if (stack === undefined) return;
    const service = await signedInService(stack);
    const owner = await signInAs(stack, await createPerson(stack, "oauth"));

    const reg = await service.client.mutation(api.core.auth.oauth.registerClient, {
      name: "Executor",
      redirectUris: [CALLBACK],
      applicationType: "native",
      door: "household",
    });

    expect(reg.outcome).toBe("registered");

    if (reg.outcome !== "registered") return;

    const clientId = formatOAuthClientId(reg.clientId);
    const verifier = secret();
    const challenge = await computeS256Challenge(verifier);

    const started = await service.client.mutation(api.core.auth.oauth.startAuth, {
      clientId,
      redirectUri: CALLBACK,
      resource: HOUSEHOLD_RESOURCE,
      door: "household",
      codeChallenge: challenge,
      clientState: "exec-state-1",
      requestedScopes: ["music:read"],
    });

    expect(started.outcome).toBe("created");

    if (started.outcome !== "created") return;

    const found = await owner.client.query(api.core.auth.oauth.lookup, {
      requestId: started.requestId,
    });

    expect(found).toMatchObject({
      requestId: started.requestId,
      clientName: "Executor",
      redirectUri: CALLBACK,
      redirectOrigin: "http://127.0.0.1:41234",
      resource: HOUSEHOLD_RESOURCE,
      door: "household",
      state: "pending",
    });

    const manualKey = await owner.client.action(api.core.auth.apiKeys.create, {
      name: "manual",
      scopes: ["account", "movies:read"],
    });

    const manualSession = await signInAt(stack, "household", "apiKey", { key: manualKey.key });

    expect(
      await refusal(
        manualSession.client.query(api.core.auth.oauth.lookup, { requestId: started.requestId }),
      ),
    ).toBe("forbidden");
    expect(
      await refusal(
        manualSession.client.action(api.core.auth.oauth.approve, {
          requestId: started.requestId,
          scopes: ["movies:read"],
        }),
      ),
    ).toBe("forbidden");

    expect(
      await refusal(
        owner.client.action(api.core.auth.oauth.approve, {
          requestId: started.requestId,
          scopes: [],
        }),
      ),
    ).toBe("invalid_args");
    expect(
      await refusal(
        owner.client.action(api.core.auth.oauth.approve, {
          requestId: started.requestId,
          scopes: ["admin"],
        }),
      ),
    ).toBe("forbidden");

    expect(
      await refusal(
        owner.client.action(api.core.auth.oauth.approve, {
          requestId: started.requestId,
          scopes: ["movies:read"],
        }),
      ),
    ).toBe("invalid_args");

    const { redirectUrl } = await owner.client.action(api.core.auth.oauth.approve, {
      requestId: started.requestId,
      scopes: ["music:read"],
      expiresInDays: 30,
    });

    const parsed = parseCode(redirectUrl);

    expect(parsed.state).toBe("exec-state-1");
    expect(parsed.code).toMatch(/^moc_/u);

    const access1Secret = secret();
    const refresh1Secret = secret();

    const baseExchange = {
      requestId: parsed.requestId,
      codeSecretHash: sha256Hex(parsed.codeSecret),
      clientId,
      redirectUri: CALLBACK,
      resource: HOUSEHOLD_RESOURCE,
      door: "household" as const,
      codeVerifier: verifier,
      accessTokenHash: sha256Hex(access1Secret),
      refreshTokenHash: sha256Hex(refresh1Secret),
    };

    expect(
      await service.client.mutation(api.core.auth.oauth.exchangeCode, {
        ...baseExchange,
        redirectUri: "http://127.0.0.1:41234/other",
      }),
    ).toMatchObject({ outcome: "invalid_grant" });

    expect(
      await service.client.mutation(api.core.auth.oauth.exchangeCode, {
        ...baseExchange,
        codeVerifier: secret(),
      }),
    ).toMatchObject({ outcome: "invalid_grant" });

    expect(
      await service.client.mutation(api.core.auth.oauth.exchangeCode, {
        ...baseExchange,
        resource: "http://wrong.test/mcp",
      }),
    ).toMatchObject({ outcome: "invalid_grant" });

    expect(
      await service.client.mutation(api.core.auth.oauth.exchangeCode, {
        ...baseExchange,
        door: "guest",
      }),
    ).toMatchObject({ outcome: "invalid_grant" });

    const exchanged = await service.client.mutation(api.core.auth.oauth.exchangeCode, baseExchange);

    expect(exchanged.outcome).toBe("issued");

    if (exchanged.outcome !== "issued") return;

    const accessToken1 = `${OAUTH_ACCESS_PREFIX}_${exchanged.keyId}.${access1Secret}`;
    const refreshToken1 = `${OAUTH_REFRESH_PREFIX}_${exchanged.keyId}.${refresh1Secret}`;

    const listed = await owner.client.query(api.core.auth.apiKeys.list, {
      paginationOpts: { numItems: 50, cursor: null },
    });

    const oauthRow = listed.page.find((row) => row.keyId === exchanged.keyId);

    expect(oauthRow).toMatchObject({
      name: "Executor",
      scopes: ["music:read"],
      kind: "oauth",
      oauth: { redirectOrigin: "http://127.0.0.1:41234", door: "household" },
      internet: false,
    });

    expect(
      await refusal(
        owner.client.mutation(api.core.auth.apiKeys.setInternet, {
          keyId: exchanged.keyId,
          internet: true,
        }),
      ),
    ).toBe("conflict");

    expect(await refusal(signInAt(stack, "household", "apiKey", { key: accessToken1 }))).toBe(
      "unauthenticated",
    );

    expect(
      await refusal(
        signInAt(stack, "household", "mcpOAuth", {
          token: accessToken1,
          resource: "http://other.test/mcp",
        }),
      ),
    ).toBe("unauthenticated");
    expect(
      await refusal(
        signInAt(stack, "guest", "mcpOAuth", {
          token: accessToken1,
          resource: HOUSEHOLD_RESOURCE,
        }),
      ),
    ).toBe("unauthenticated");

    const beforeRedeem = Date.now();

    const mcpSession1 = await signInAt(stack, "household", "mcpOAuth", {
      token: accessToken1,
      resource: HOUSEHOLD_RESOURCE,
    });

    const current = await mcpSession1.client.query(api.core.auth.sessions.current, {});

    expect(current.kind).toBe("apiKey");
    expect(current.scopes).toEqual(["music:read"]);

    const sessionsList = await owner.client.query(api.core.auth.sessions.list, {
      paginationOpts: { numItems: 50, cursor: null },
    });

    const sessionRow = sessionsList.page.find((s) => s.sessionId === current.sessionId);

    expect(sessionRow).toBeDefined();
    expect((sessionRow?.expiresAt ?? Infinity) - beforeRedeem).toBeLessThanOrEqual(
      OAUTH_ACCESS_TOKEN_LIFETIME_MS + 5_000,
    );

    const access2Secret = secret();
    const refresh2Secret = secret();

    const refreshed = await service.client.mutation(api.core.auth.oauth.refreshGrant, {
      keyId: exchanged.keyId,
      refreshSecretHash: sha256Hex(refresh1Secret),
      clientId,
      resource: HOUSEHOLD_RESOURCE,
      door: "household",
      newAccessTokenHash: sha256Hex(access2Secret),
      newRefreshTokenHash: sha256Hex(refresh2Secret),
    });

    expect(refreshed).toMatchObject({ outcome: "issued", scope: "music:read" });
    expect(await refusal(mcpSession1.client.query(api.core.auth.sessions.current, {}))).toBe(
      "unauthenticated",
    );

    const accessToken2 = `${OAUTH_ACCESS_PREFIX}_${exchanged.keyId}.${access2Secret}`;

    const mcpSession2 = await signInAt(stack, "household", "mcpOAuth", {
      token: accessToken2,
      resource: HOUSEHOLD_RESOURCE,
    });

    expect((await mcpSession2.client.query(api.core.auth.sessions.current, {})).scopes).toEqual([
      "music:read",
    ]);

    const reused = await service.client.mutation(api.core.auth.oauth.refreshGrant, {
      keyId: exchanged.keyId,
      refreshSecretHash: sha256Hex(refresh1Secret),
      clientId,
      door: "household",
      newAccessTokenHash: sha256Hex(secret()),
      newRefreshTokenHash: sha256Hex(secret()),
    });

    expect(reused).toMatchObject({ outcome: "invalid_grant" });
    expect(await refusal(mcpSession2.client.query(api.core.auth.sessions.current, {}))).toBe(
      "unauthenticated",
    );
    expect(
      await service.client.mutation(api.core.auth.oauth.refreshGrant, {
        keyId: exchanged.keyId,
        refreshSecretHash: sha256Hex(refresh2Secret),
        clientId,
        door: "household",
        newAccessTokenHash: sha256Hex(secret()),
        newRefreshTokenHash: sha256Hex(secret()),
      }),
    ).toMatchObject({ outcome: "invalid_grant" });

    expect(refreshToken1).toMatch(/^mor_/u);
    expect(
      await service.client.mutation(api.core.auth.oauth.revokeToken, {
        tokenKind: "access",
        keyId: manualKey.keyId,
        secretHash: sha256Hex("anything"),
        door: "household",
      }),
    ).toEqual({ revoked: false });
    expect(await refusal(manualSession.client.query(api.core.auth.sessions.current, {}))).toBe(
      "accepted",
    );
  });

  it("handles denial, authorization code replay revocation, and guest-door internet switch checks", async () => {
    if (stack === undefined) return;
    const service = await signedInService(stack);
    const owner = await signInAs(stack, await createPerson(stack, "oauth-edge"));
    const admin = (await sharedAdmin(stack)).signedIn;

    const reg = await service.client.mutation(api.core.auth.oauth.registerClient, {
      name: "Executor",
      redirectUris: [CALLBACK],
      applicationType: "native",
      door: "household",
    });

    if (reg.outcome !== "registered") throw new Error("expected registration");
    const clientId = formatOAuthClientId(reg.clientId);
    const verifier = secret();
    const challenge = await computeS256Challenge(verifier);

    const reqDeny = await service.client.mutation(api.core.auth.oauth.startAuth, {
      clientId,
      redirectUri: CALLBACK,
      resource: HOUSEHOLD_RESOURCE,
      door: "household",
      codeChallenge: challenge,
      clientState: "keep-state",
      requestedScopes: ["mcp"],
    });

    if (reqDeny.outcome !== "created") throw new Error("expected request");

    const denied = await owner.client.mutation(api.core.auth.oauth.deny, {
      requestId: reqDeny.requestId,
    });

    const deniedUrl = new URL(denied.redirectUrl);

    expect(deniedUrl.searchParams.get("error")).toBe("access_denied");
    expect(deniedUrl.searchParams.get("state")).toBe("keep-state");

    expect(
      await service.client.mutation(api.core.auth.oauth.exchangeCode, {
        requestId: reqDeny.requestId,
        codeSecretHash: sha256Hex("anything"),
        clientId,
        redirectUri: CALLBACK,
        door: "household",
        codeVerifier: verifier,
        accessTokenHash: sha256Hex(secret()),
        refreshTokenHash: sha256Hex(secret()),
      }),
    ).toMatchObject({ outcome: "invalid_grant" });

    const reqReplay = await service.client.mutation(api.core.auth.oauth.startAuth, {
      clientId,
      redirectUri: CALLBACK,
      resource: HOUSEHOLD_RESOURCE,
      door: "household",
      codeChallenge: challenge,
      requestedScopes: ["mcp"],
    });

    if (reqReplay.outcome !== "created") throw new Error("expected request");

    const approved = await owner.client.action(api.core.auth.oauth.approve, {
      requestId: reqReplay.requestId,
      scopes: ["movies:read"],
    });

    const parsed = parseCode(approved.redirectUrl);
    const accessSecret = secret();

    const exchange = {
      requestId: parsed.requestId,
      codeSecretHash: sha256Hex(parsed.codeSecret),
      clientId,
      redirectUri: CALLBACK,
      resource: HOUSEHOLD_RESOURCE,
      door: "household" as const,
      codeVerifier: verifier,
      accessTokenHash: sha256Hex(accessSecret),
      refreshTokenHash: sha256Hex(secret()),
    };

    const first = await service.client.mutation(api.core.auth.oauth.exchangeCode, exchange);

    if (first.outcome !== "issued") throw new Error("expected issued");

    const session = await signInAt(stack, "household", "mcpOAuth", {
      token: `${OAUTH_ACCESS_PREFIX}_${first.keyId}.${accessSecret}`,
      resource: HOUSEHOLD_RESOURCE,
    });

    expect(await refusal(session.client.query(api.core.auth.sessions.current, {}))).toBe(
      "accepted",
    );

    const mismatches = await Promise.all(
      [{ codeSecretHash: sha256Hex(secret()) }, { codeVerifier: secret() }].map((mismatch) =>
        service.client.mutation(api.core.auth.oauth.exchangeCode, { ...exchange, ...mismatch }),
      ),
    );

    expect(mismatches.map((result) => result.outcome)).toEqual(["invalid_grant", "invalid_grant"]);
    expect(await refusal(session.client.query(api.core.auth.sessions.current, {}))).toBe(
      "accepted",
    );

    expect(await service.client.mutation(api.core.auth.oauth.exchangeCode, exchange)).toMatchObject(
      { outcome: "invalid_grant" },
    );

    expect(await refusal(session.client.query(api.core.auth.sessions.current, {}))).toBe(
      "unauthenticated",
    );

    await setGuestAddress(stack, GUEST_ADDRESS);
    await admin.client.mutation(api.core.server.agents.configure, { internet: true });

    const guestReg = await service.client.mutation(api.core.auth.oauth.registerClient, {
      name: "Cloud Agent",
      redirectUris: ["https://cloud.executor.dev/callback"],
      applicationType: "web",
      door: "guest",
    });

    if (guestReg.outcome !== "registered") throw new Error("expected guest client");
    const guestClientId = formatOAuthClientId(guestReg.clientId);

    const guestReq = await service.client.mutation(api.core.auth.oauth.startAuth, {
      clientId: guestClientId,
      redirectUri: "https://cloud.executor.dev/callback",
      resource: GUEST_RESOURCE,
      door: "guest",
      codeChallenge: challenge,
      requestedScopes: ["mcp"],
    });

    if (guestReq.outcome !== "created") throw new Error("expected guest request");

    expect(
      (
        await failureOf(
          owner.client.action(api.core.auth.oauth.approve, {
            requestId: guestReq.requestId,
            scopes: ["movies:read"],
          }),
        )
      ).code,
    ).toBe("invalid_args");

    const guestApproved = await owner.client.action(api.core.auth.oauth.approve, {
      requestId: guestReq.requestId,
      scopes: ["movies:read"],
      internet: true,
    });

    const guestParsed = parseCode(guestApproved.redirectUrl);
    const guestAccessSecret = secret();
    const guestRefreshSecret = secret();

    const guestIssued = await service.client.mutation(api.core.auth.oauth.exchangeCode, {
      requestId: guestParsed.requestId,
      codeSecretHash: sha256Hex(guestParsed.codeSecret),
      clientId: guestClientId,
      redirectUri: "https://cloud.executor.dev/callback",
      resource: GUEST_RESOURCE,
      door: "guest",
      codeVerifier: verifier,
      accessTokenHash: sha256Hex(guestAccessSecret),
      refreshTokenHash: sha256Hex(guestRefreshSecret),
    });

    if (guestIssued.outcome !== "issued") throw new Error("expected guest grant");

    const guestAccess = `${OAUTH_ACCESS_PREFIX}_${guestIssued.keyId}.${guestAccessSecret}`;

    const guestSession = await signInAt(stack, "guest", "mcpOAuth", {
      token: guestAccess,
      resource: GUEST_RESOURCE,
    });

    expect((await guestSession.client.query(api.core.auth.sessions.current, {})).internet).toBe(
      true,
    );

    await admin.client.mutation(api.core.server.agents.configure, { internet: false });
    expect((await guestSession.client.query(api.core.auth.sessions.current, {})).internet).toBe(
      false,
    );
    expect(
      await refusal(
        signInAt(stack, "guest", "mcpOAuth", { token: guestAccess, resource: GUEST_RESOURCE }),
      ),
    ).toBe("unauthenticated");
    expect(
      await service.client.mutation(api.core.auth.oauth.refreshGrant, {
        keyId: guestIssued.keyId,
        refreshSecretHash: sha256Hex(guestRefreshSecret),
        clientId: guestClientId,
        resource: GUEST_RESOURCE,
        door: "guest",
        newAccessTokenHash: sha256Hex(secret()),
        newRefreshTokenHash: sha256Hex(secret()),
      }),
    ).toMatchObject({ outcome: "invalid_grant" });

    await admin.client.mutation(api.core.server.agents.configure, { internet: true });
    expect(
      await service.client.mutation(api.core.auth.oauth.refreshGrant, {
        keyId: guestIssued.keyId,
        refreshSecretHash: sha256Hex(guestRefreshSecret),
        clientId: guestClientId,
        resource: GUEST_RESOURCE,
        door: "guest",
        newAccessTokenHash: sha256Hex(secret()),
        newRefreshTokenHash: sha256Hex(secret()),
      }),
    ).toMatchObject({ outcome: "invalid_grant" });
  });
});
