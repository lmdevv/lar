import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { disabledButton, noop, textOf } from "@/components/admin/testing";

import { initialApprovedScopes, OAuthApproveView } from "./oauth-approve";
import type { OAuthApproveStep, OAuthRequest } from "./oauth-approve";
import { oauthApproveStep } from "./oauth-approve-step";
import type { OAuthLookup } from "./oauth-approve-step";

const lookupData = (fields: Partial<OAuthLookup> = {}): OAuthLookup => ({
  requestId: "req123",
  clientName: "Executor",
  redirectUri: "http://127.0.0.1:41234/api/oauth/callback",
  redirectOrigin: "http://127.0.0.1:41234",
  resource: "http://nas.tailnet.ts.net:8080/mcp",
  requestedScopes: ["mcp"],
  state: "pending",
  ...fields,
});

const pendingRequest = (fields: Partial<OAuthRequest> = {}): OAuthRequest => ({
  requestId: "req123",
  clientName: "Executor",
  redirectUri: "http://127.0.0.1:41234/api/oauth/callback",
  redirectOrigin: "http://127.0.0.1:41234",
  resource: "http://nas.tailnet.ts.net:8080/mcp",
  requestedScopes: ["mcp"],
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
  const username = "ada";

  it("shows checking while the lookup is loading", () => {
    expect(
      oauthApproveStep({
        requestId: "req123",
        lookup: { status: "loading" },
        answer: { kind: "idle" },
        username,
      }),
    ).toEqual({ kind: "checking" });
  });

  it("shows invalid when request id is missing, not found, or ended", () => {
    expect(
      oauthApproveStep({
        requestId: undefined,
        lookup: { status: "loading" },
        answer: { kind: "idle" },
        username,
      }),
    ).toMatchObject({ kind: "invalid", title: "Missing authorization request." });

    expect(
      oauthApproveStep({
        requestId: "   ",
        lookup: { status: "loading" },
        answer: { kind: "idle" },
        username,
      }),
    ).toMatchObject({ kind: "invalid", title: "Missing authorization request." });

    expect(
      oauthApproveStep({
        requestId: "req123",
        lookup: { status: "error", error: { _tag: "NotFound" }, retry: noop },
        answer: { kind: "idle" },
        username,
      }),
    ).toMatchObject({ kind: "invalid", title: "That authorization request wasn't found." });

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
          answer: { kind: "idle" },
          username,
        }),
      ).toMatchObject({ kind: "invalid", title });
    }
  });

  it("shows unreachable when lookup fails for another reason", () => {
    expect(
      oauthApproveStep({
        requestId: "req123",
        lookup: {
          status: "error",
          error: { _tag: "TransportError", message: "down" },
          retry: noop,
        },
        answer: { kind: "idle" },
        username,
      }),
    ).toMatchObject({ kind: "unreachable" });
  });

  it("keeps the approval form mounted while approve or deny is in flight", () => {
    expect(
      oauthApproveStep({
        requestId: "req123",
        lookup: { status: "success", data: lookupData({ state: "approved" }) },
        answer: { kind: "approving" },
        username,
      }),
    ).toMatchObject({ kind: "decide", username, answer: { kind: "approving" } });

    expect(
      oauthApproveStep({
        requestId: "req123",
        lookup: { status: "success", data: lookupData({ state: "denied" }) },
        answer: { kind: "denying" },
        username,
      }),
    ).toMatchObject({ kind: "decide", username, answer: { kind: "denying" } });
  });

  it("transitions to returning once approved or denied", () => {
    expect(
      oauthApproveStep({
        requestId: "req123",
        lookup: { status: "success", data: lookupData({ state: "approved" }) },
        answer: {
          kind: "returning",
          outcome: "approved",
          clientName: "Executor",
          redirectUrl: "http://127.0.0.1:41234/api/oauth/callback?code=moc_1.s",
        },
        username,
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
      username: "ada",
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
    expect(text).not.toContain("Allow from the internet");
    expect(disabledButton(element, "Approve")).toBe(false);
    expect(disabledButton(element, "Deny")).toBe(false);
  });

  it("limits explicit scope requests to the permissions this account can grant", () => {
    const element = view({
      kind: "decide",
      request: pendingRequest({ requestedScopes: ["mcp", "music:read"] }),
      username: "ada",
      answer: { kind: "idle" },
    });

    expect(textOf(element)).toContain("Browse music");
    expect(textOf(element)).not.toContain("Browse movies");
    expect(textOf(element)).not.toContain("Admin");

    const unavailable = view({
      kind: "decide",
      request: pendingRequest({ requestedScopes: ["music:edit"] }),
      username: "ada",
      answer: { kind: "idle" },
    });

    expect(disabledButton(unavailable, "Approve")).toBe(true);
    expect(textOf(unavailable)).toContain("cannot grant");
  });

  it("disables controls while approving or denying and shows submission errors", () => {
    const busy = view({
      kind: "decide",
      request: pendingRequest(),
      username: "ada",
      answer: { kind: "approving" },
    });

    expect(disabledButton(busy, "Approve")).toBe(true);
    expect(disabledButton(busy, "Deny")).toBe(true);

    const failed = view({
      kind: "decide",
      request: pendingRequest(),
      username: "ada",
      answer: {
        kind: "failed",
        message: "That request has expired. Start again from your MCP client.",
      },
    });

    expect(textOf(failed)).toContain("That request has expired. Start again from your MCP client.");
    expect(disabledButton(failed, "Approve")).toBe(false);
    expect(disabledButton(failed, "Deny")).toBe(false);
  });

  it("renders checking, unreachable retry, and fallback return links after approval or denial", () => {
    expect(renderToStaticMarkup(view({ kind: "checking" }))).toContain(
      'aria-label="Checking request"',
    );

    const unreachable = view({ kind: "unreachable", message: "Can't reach the server." });

    expect(textOf(unreachable)).toContain("Can't check that request.");
    expect(disabledButton(unreachable, "Try again")).toBe(false);

    const approvedHtml = renderToStaticMarkup(
      view({
        kind: "returning",
        outcome: "approved",
        clientName: "Executor",
        redirectUrl: "http://127.0.0.1:41234/api/oauth/callback?code=moc_1.s&state=st",
      }),
    );

    expect(approvedHtml).toContain("Returning to Executor.");
    expect(approvedHtml).toContain(
      'href="http://127.0.0.1:41234/api/oauth/callback?code=moc_1.s&amp;state=st"',
    );

    const deniedHtml = renderToStaticMarkup(
      view({
        kind: "returning",
        outcome: "denied",
        clientName: "Executor",
        redirectUrl: "http://127.0.0.1:41234/api/oauth/callback?error=access_denied",
      }),
    );

    expect(deniedHtml).toContain("Denied access for Executor.");
  });
});
