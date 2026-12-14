import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { disabledButton, noop, textOf } from "@/components/admin/testing";

import { initialApprovedScopes, OAuthApproveView } from "./oauth-approve";
import type { OAuthApproveStep, PendingOAuth } from "./oauth-approve";
import { oauthApproveStep } from "./oauth-approve-step";
import type { OAuthLookup } from "./oauth-approve-step";

const lookupData = (fields: Partial<OAuthLookup> = {}): OAuthLookup => ({
  requestId: "req123",
  clientName: "Executor",
  redirectUri: "http://127.0.0.1:41234/api/oauth/callback",
  redirectOrigin: "http://127.0.0.1:41234",
  resource: "http://nas.tailnet.ts.net:8080/mcp",
  door: "household",
  requestedScopes: ["mcp"],
  state: "pending",
  expiresAt: Date.UTC(2026, 11, 14, 12, 0),
  internetAvailable: false,
  ...fields,
});

const pendingRequest = (fields: Partial<PendingOAuth> = {}): PendingOAuth => ({
  requestId: "req123",
  clientName: "Executor",
  redirectUri: "http://127.0.0.1:41234/api/oauth/callback",
  redirectOrigin: "http://127.0.0.1:41234",
  resource: "http://nas.tailnet.ts.net:8080/mcp",
  door: "household",
  requestedScopes: ["mcp"],
  internetAvailable: false,
  username: "ada",
  ...fields,
});

const GRANTABLE = [
  "movies:read",
  "movies:play",
  "movies:edit",
  "music:read",
  "music:play",
  "account",
  "admin",
] as const;

const view = (step: OAuthApproveStep) => (
  <OAuthApproveView
    step={step}
    grantable={GRANTABLE}
    actions={{ onApprove: noop, onDeny: noop, onRetry: noop }}
  />
);

describe("oauthApproveStep", () => {
  const me = { username: "ada", scopes: [...GRANTABLE] };

  it("shows invalid when request id is missing or ended", () => {
    expect(
      oauthApproveStep({
        requestId: undefined,
        lookup: { status: "loading" },
        decision: null,
        answer: { kind: "idle" },
        me,
      }),
    ).toMatchObject({ kind: "invalid", title: "Missing authorization request." });

    for (const [state, title] of [
      ["expired", "This request has expired."],
      ["denied", "This request was already denied."],
      ["approved", "This request was already used."],
      ["consumed", "This request was already used."],
    ] as const) {
      expect(
        oauthApproveStep({
          requestId: "req123",
          lookup: { status: "success", data: lookupData({ state }) },
          decision: null,
          answer: { kind: "idle" },
          me,
        }),
      ).toMatchObject({ kind: "invalid", title });
    }
  });

  it("transitions to returning once approved or denied", () => {
    expect(
      oauthApproveStep({
        requestId: "req123",
        lookup: { status: "success", data: lookupData({ state: "approved" }) },
        decision: {
          kind: "approved",
          clientName: "Executor",
          redirectUrl: "http://127.0.0.1:41234/api/oauth/callback?code=moc_1.s",
        },
        answer: { kind: "approving" },
        me,
      }),
    ).toEqual({
      kind: "returning",
      outcome: "approved",
      clientName: "Executor",
      redirectUrl: "http://127.0.0.1:41234/api/oauth/callback?code=moc_1.s",
    });
  });

  it("picks sensible initial scopes from requested Lar scopes or defaults", () => {
    expect(initialApprovedScopes(["mcp"], GRANTABLE)).toEqual(["movies:read", "movies:play"]);
    expect(initialApprovedScopes(["mcp", "music:read"], GRANTABLE)).toEqual(["music:read"]);
    expect(initialApprovedScopes(["mcp"], ["music:read"])).toEqual(["music:read"]);
  });
});

describe("OAuthApproveView", () => {
  it("shows unverified client notice, account, callback origin, destination, and scope choices", () => {
    const element = view({
      kind: "decide",
      request: pendingRequest(),
      answer: { kind: "idle" },
    });

    const text = textOf(element);

    expect(text).toContain("Executor wants MCP access as ada.");
    expect(text).toContain("self-reported and unverified");
    expect(text).toContain("http://127.0.0.1:41234");
    expect(text).toContain("http://127.0.0.1:41234/api/oauth/callback");
    expect(text).toContain("http://nas.tailnet.ts.net:8080/mcp");
    expect(text).toContain("Tool permissions");
    expect(text).toContain("Browse movies");
    expect(text).toContain("Browse music");
    expect(text).toContain("Admin");
    expect(disabledButton(element, "Approve")).toBe(false);
  });

  it("limits explicit scope requests to the permissions this account can grant", () => {
    const element = view({
      kind: "decide",
      request: pendingRequest({ requestedScopes: ["mcp", "music:read"] }),
      answer: { kind: "idle" },
    });

    expect(textOf(element)).toContain("Browse music");
    expect(textOf(element)).not.toContain("Browse movies");
    expect(textOf(element)).not.toContain("Admin");

    const unavailable = view({
      kind: "decide",
      request: pendingRequest({ requestedScopes: ["music:edit"] }),
      answer: { kind: "idle" },
    });

    expect(disabledButton(unavailable, "Approve")).toBe(true);
    expect(textOf(unavailable)).toContain("cannot grant");
  });

  it("requires explicit internet approval for guest-door requests", () => {
    const guestOff = view({
      kind: "decide",
      request: pendingRequest({ door: "guest", internetAvailable: false }),
      answer: { kind: "idle" },
    });

    expect(textOf(guestOff)).toContain("Agents from the internet are currently turned off");
    expect(disabledButton(guestOff, "Approve")).toBe(true);

    const guestOn = view({
      kind: "decide",
      request: pendingRequest({ door: "guest", internetAvailable: true }),
      answer: { kind: "idle" },
    });

    expect(textOf(guestOn)).toContain("Allow from the internet");
    // Unchecked by default, so Approve stays disabled until explicitly toggled on.
    expect(disabledButton(guestOn, "Approve")).toBe(true);
  });

  it("renders a fallback return link after approval or denial", () => {
    const html = renderToStaticMarkup(
      view({
        kind: "returning",
        outcome: "approved",
        clientName: "Executor",
        redirectUrl: "http://127.0.0.1:41234/api/oauth/callback?code=moc_1.s&state=st",
      }),
    );

    expect(html).toContain("Returning to Executor.");
    expect(html).toContain(
      'href="http://127.0.0.1:41234/api/oauth/callback?code=moc_1.s&amp;state=st"',
    );
  });
});
