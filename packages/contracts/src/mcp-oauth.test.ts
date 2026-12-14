import { describe, expect, it } from "vitest";

import {
  buildCallbackRedirectUrl,
  canonicalMcpResource,
  computeS256Challenge,
  formatOAuthClientId,
  isValidCodeChallenge,
  isValidCodeVerifier,
  matchesMcpResource,
  matchesRegisteredRedirect,
  normalizeClientName,
  normalizeResourceUri,
  OAUTH_ALLOWED_SCOPES,
  parseOAuthClientId,
  parseRequestedScopes,
  validateRedirectUri,
} from "./mcp-oauth";

describe("native callback ports", () => {
  it.each(["127.0.0.1", "[::1]"])(
    "allows a new port only for the same native IP callback on %s",
    (host) => {
      const registered = `http://${host}:1234/cb?app=lar`;
      const changed = `http://${host}:5678/cb?app=lar`;
      const client = { applicationType: "native", redirectUris: [registered] } as const;

      expect(matchesRegisteredRedirect(client, changed)).toBe(true);
      expect(matchesRegisteredRedirect(client, changed + "2")).toBe(false);
      expect(matchesRegisteredRedirect(client, changed.replace("/cb", "/other"))).toBe(false);
      expect(matchesRegisteredRedirect(client, changed.replace(host, "localhost"))).toBe(false);
      expect(matchesRegisteredRedirect(client, changed.replace("5678", "99999"))).toBe(false);
      expect(matchesRegisteredRedirect({ ...client, applicationType: "web" }, changed)).toBe(false);
      expect(
        matchesRegisteredRedirect(
          { ...client, redirectUris: ["https://example.org:1234/cb"] },
          "https://example.org:5678/cb",
        ),
      ).toBe(false);
    },
  );
});

describe("validateRedirectUri", () => {
  it("accepts exact HTTPS callbacks and HTTP loopback callbacks", () => {
    expect(validateRedirectUri("http://127.0.0.1:41234/api/oauth/callback")).toEqual({
      uri: "http://127.0.0.1:41234/api/oauth/callback",
      origin: "http://127.0.0.1:41234",
      loopback: true,
    });
    expect(validateRedirectUri("http://localhost:3000/callback")).toEqual({
      uri: "http://localhost:3000/callback",
      origin: "http://localhost:3000",
      loopback: true,
    });
    expect(validateRedirectUri("http://[::1]:5050/cb")).toEqual({
      uri: "http://[::1]:5050/cb",
      origin: "http://[::1]:5050",
      loopback: true,
    });
    expect(validateRedirectUri("https://app.executor.dev/api/oauth/callback")).toEqual({
      uri: "https://app.executor.dev/api/oauth/callback",
      origin: "https://app.executor.dev",
      loopback: false,
    });
  });

  it("rejects non-loopback HTTP, fragments, embedded credentials, and unsafe schemes", () => {
    for (const bad of [
      "",
      "http://example.com/callback",
      "http://192.168.1.50:8080/callback",
      "https://app.executor.dev/callback#frag",
      "http://127.0.0.1:41234/callback#frag",
      "https://user:pass@app.executor.dev/callback",
      "javascript:alert(1)",
      "data:text/html,hi",
      "file:///etc/passwd",
      " https://app.executor.dev/callback",
      "https://app.executor.dev/callback\n",
    ]) {
      expect(validateRedirectUri(bad), bad).toBeNull();
    }
  });
});

describe("canonical MCP resource matching", () => {
  it("matches exact canonical /mcp URIs and rejects mismatched paths, queries, or hosts", () => {
    const expected = canonicalMcpResource("http://nas.tailnet.ts.net:8080/");

    expect(expected).toBe("http://nas.tailnet.ts.net:8080/mcp");
    expect(matchesMcpResource("http://nas.tailnet.ts.net:8080/mcp", expected)).toBe(true);
    expect(matchesMcpResource("http://NAS.TAILNET.TS.NET:8080/mcp/", expected)).toBe(true);

    for (const bad of [
      "http://nas.tailnet.ts.net:8080/mcp?foo=1",
      "http://nas.tailnet.ts.net:8080/mcp#x",
      "http://nas.tailnet.ts.net:8080/other",
      "https://nas.tailnet.ts.net:8080/mcp",
      "http://evil.test:8080/mcp",
      "http://user@nas.tailnet.ts.net:8080/mcp",
    ]) {
      expect(matchesMcpResource(bad, expected), bad).toBe(false);
    }

    expect(normalizeResourceUri("ftp://example.com/mcp")).toBeNull();
  });
});

describe("PKCE S256 helpers", () => {
  it("matches RFC 7636 Appendix B test vector", async () => {
    const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    const expected = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

    expect(isValidCodeVerifier(verifier)).toBe(true);
    expect(isValidCodeChallenge(expected)).toBe(true);
    expect(await computeS256Challenge(verifier)).toBe(expected);
  });

  it("rejects malformed verifiers and challenges", () => {
    expect(isValidCodeVerifier("short")).toBe(false);
    expect(isValidCodeVerifier("a".repeat(129))).toBe(false);
    expect(isValidCodeVerifier(`${"a".repeat(42)} `)).toBe(false);
    expect(isValidCodeChallenge("short")).toBe(false);
    expect(isValidCodeChallenge(`${"a".repeat(42)}=`)).toBe(false);
  });
});

describe("scope, client id, client name, and callback URL helpers", () => {
  it("parses mcp and Lar scopes, defaulting omitted scope to mcp, and rejects unknown tokens", () => {
    expect(parseRequestedScopes(undefined)).toEqual(["mcp"]);
    expect(parseRequestedScopes("")).toEqual(["mcp"]);
    expect(parseRequestedScopes("mcp")).toEqual(["mcp"]);
    expect(parseRequestedScopes("mcp movies:read movies:read")).toEqual(["mcp", "movies:read"]);
    expect(parseRequestedScopes("unknown_scope")).toBeNull();
    expect(parseRequestedScopes("mcp invalid")).toBeNull();
    expect(OAUTH_ALLOWED_SCOPES).toContain("mcp");
    expect(OAUTH_ALLOWED_SCOPES).toContain("movies:read");
    expect(OAUTH_ALLOWED_SCOPES).toContain("admin");
  });

  it("formats and parses client ids, normalizes names, and builds callback URLs", () => {
    expect(formatOAuthClientId("abc123")).toBe("mc_abc123");
    expect(parseOAuthClientId("mc_abc123")).toBe("abc123");
    expect(parseOAuthClientId("mk_abc123")).toBeNull();
    expect(parseOAuthClientId("mc_BAD")).toBeNull();

    expect(normalizeClientName(undefined)).toBe("MCP client");
    expect(normalizeClientName("  \n\tExecutor\u0007  Local  ")).toBe("Executor Local");
    expect(normalizeClientName("x".repeat(100))).toHaveLength(64);

    expect(
      buildCallbackRedirectUrl("http://127.0.0.1:41234/api/oauth/callback", {
        code: "moc_r1.secret",
        state: "st-1",
        unused: undefined,
      }),
    ).toBe("http://127.0.0.1:41234/api/oauth/callback?code=moc_r1.secret&state=st-1");
  });
});
