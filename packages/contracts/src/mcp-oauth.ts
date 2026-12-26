/**
 * MCP OAuth 2.1 protocol constants, opaque token shapes, PKCE S256 verification, and exact
 * callback/resource validation shared between the media service and the core's Convex functions.
 *
 * Plain TypeScript with no Effect import, as the core's Convex functions read it.
 */
import { toBase64Url } from "./ticket";

/** The OAuth scope tokens accepted in authorization requests: `"mcp"` and Lar credential scopes. */
export const OAUTH_ALLOWED_SCOPES = [
  "mcp",
  "movies:read",
  "movies:play",
  "movies:edit",
  "music:read",
  "music:play",
  "music:edit",
  "photos:read",
  "photos:play",
  "photos:edit",
  "account",
  "admin",
] as const;

/** Prefix of a registered public OAuth client id: `mc_<rowId>`. */
export const OAUTH_CLIENT_PREFIX = "mc";

/** Prefix of a one-time OAuth authorization code: `moc_<requestId>.<secret>`. */
export const OAUTH_CODE_PREFIX = "moc";

/** Prefix of an opaque MCP OAuth access token: `moa_<keyId>.<secret>`. */
export const OAUTH_ACCESS_PREFIX = "moa";

/** Prefix of a rotating opaque MCP OAuth refresh token: `mor_<keyId>.<secret>`. */
export const OAUTH_REFRESH_PREFIX = "mor";

/** Path of RFC 9728 Protected Resource Metadata for `/mcp`. */
export const OAUTH_PROTECTED_RESOURCE_MCP_PATH = "/.well-known/oauth-protected-resource/mcp";

/** Fallback root path of RFC 9728 Protected Resource Metadata. */
export const OAUTH_PROTECTED_RESOURCE_PATH = "/.well-known/oauth-protected-resource";

/** Path of RFC 8414 OAuth Authorization Server Metadata. */
export const OAUTH_AUTH_SERVER_METADATA_PATH = "/.well-known/oauth-authorization-server";

/** Path of RFC 7591 Dynamic Client Registration. */
export const OAUTH_REGISTER_PATH = "/api/oauth/register";

/** Path of the OAuth 2.1 Authorization Endpoint. */
export const OAUTH_AUTHORIZE_PATH = "/api/oauth/authorize";

/** Path of the OAuth 2.1 Token Endpoint. */
export const OAUTH_TOKEN_PATH = "/api/oauth/token";

/** Path of the RFC 7009 Token Revocation Endpoint. */
export const OAUTH_REVOKE_PATH = "/api/oauth/revoke";

/** Path of the account client's explicit OAuth approval page. */
export const OAUTH_APPROVE_PAGE_PATH = "/oauth/approve";

/** The OAuth scope advertised for MCP connections; fine-grained Lar scopes are chosen at approval. */
export const OAUTH_MCP_SCOPE = "mcp";

/** How long a pending authorization request waits for explicit approval (10 minutes). */
export const OAUTH_REQUEST_LIFETIME_MS = 10 * 60 * 1000;

/** How long an approved authorization code may be exchanged (2 minutes). */
export const OAUTH_CODE_LIFETIME_MS = 2 * 60 * 1000;

/** How long an issued MCP OAuth access token works before refresh (15 minutes). */
export const OAUTH_ACCESS_TOKEN_LIFETIME_MS = 15 * 60 * 1000;

/** How long a rotating refresh token stays valid when unused (30 days, capped at grant expiry). */
export const OAUTH_REFRESH_TOKEN_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

/** The most redirect URIs one dynamically registered client may hold. */
export const OAUTH_REDIRECT_URIS_MAX = 10;

/** The longest accepted redirect URI, in code units. */
const REDIRECT_URI_MAX = 2048;

/** The longest accepted client name, in code units. */
const CLIENT_NAME_MAX = 64;

/** The longest accepted OAuth `state` parameter, in code units. */
export const OAUTH_STATE_MAX = 512;

/** Syntax of an opaque MCP OAuth access token: `moa_<rowId>.<secret>`. */
export const OAUTH_ACCESS_TOKEN_PATTERN = /^moa_([a-z0-9]{1,64})\.([\w-]{20,128})$/u;

/** Syntax of a rotating MCP OAuth refresh token: `mor_<rowId>.<secret>`. */
export const OAUTH_REFRESH_TOKEN_PATTERN = /^mor_([a-z0-9]{1,64})\.([\w-]{20,128})$/u;

/** Syntax of a one-time OAuth authorization code: `moc_<rowId>.<secret>`. */
export const OAUTH_CODE_PATTERN = /^moc_([a-z0-9]{1,64})\.([\w-]{20,128})$/u;

const CLIENT_ID_PATTERN = /^mc_([a-z0-9]{1,64})$/u;

/** An S256 PKCE code challenge is 32 SHA-256 bytes as unpadded base64url (43 chars). */
const CODE_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/u;

/** RFC 7636 §4.1 code verifier grammar (43 to 128 unreserved characters). */
const CODE_VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/u;

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "[::1]", "localhost"]);

const encoder = new TextEncoder();

/** Formats a Convex `oauthClients` row id as a public OAuth `client_id`. */
export const formatOAuthClientId = (rowId: string): string => `${OAUTH_CLIENT_PREFIX}_${rowId}`;

/** Extracts the Convex row id from a public OAuth `client_id`, or null when malformed. */
export const parseOAuthClientId = (clientId: string): string | null =>
  CLIENT_ID_PATTERN.exec(clientId)?.[1] ?? null;

/** A validated OAuth redirect URI with its exact text, displayed origin, and loopback flag. */
export interface ValidatedRedirectUri {
  readonly uri: string;
  readonly origin: string;
  readonly loopback: boolean;
}

const parseUrl = (text: string): URL | null => {
  try {
    return new URL(text);
  } catch {
    return null;
  }
};

const hasControlChar = (text: string): boolean => {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);

    if (code <= 0x1f || code === 0x7f) return true;
  }

  return false;
};

const stripControlChars = (text: string): string => {
  let result = "";

  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);

    result += code <= 0x1f || code === 0x7f ? " " : (text[index] ?? "");
  }

  return result;
};

/**
 * Checks `raw` as an OAuth callback URI: exact HTTPS URI or HTTP loopback URI (`127.0.0.1`,
 * `[::1]`, or `localhost`), with no fragment, no embedded credentials, and no control characters.
 * Returns null for any other URI.
 */
export const validateRedirectUri = (raw: string): ValidatedRedirectUri | null => {
  if (
    raw.length === 0 ||
    raw.length > REDIRECT_URI_MAX ||
    raw.trim() !== raw ||
    hasControlChar(raw)
  ) {
    return null;
  }

  const parsed = parseUrl(raw);

  if (
    parsed === null ||
    parsed.hash !== "" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.hostname === ""
  ) {
    return null;
  }

  const loopback = LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());

  if (parsed.protocol === "https:") {
    return { uri: raw, origin: parsed.origin, loopback };
  }

  if (parsed.protocol === "http:" && loopback) {
    return { uri: raw, origin: parsed.origin, loopback: true };
  }

  return null;
};

/** Checks all registered callbacks before removing duplicates. */
export const registeredRedirects = (uris: ReadonlyArray<string>) => {
  if (uris.length === 0 || uris.length > OAUTH_REDIRECT_URIS_MAX)
    return { error: `Provide 1 to ${String(OAUTH_REDIRECT_URIS_MAX)} redirect URIs` };

  if (uris.some((uri) => validateRedirectUri(uri) === null))
    return { error: "Redirect URIs must use https or http loopback without fragments" };

  return { redirectUris: [...new Set(uris)] };
};

// Only the port can vary for a native IP loopback callback (RFC 8252 §7.3).
const nativeLoopback = /^http:\/\/(?:127\.0\.0\.1|\[::1\])(?::[0-9]+)?(?=[/?]|$)/u;

const withoutLoopbackPort = (uri: string): string =>
  uri.replace(nativeLoopback, (authority) => authority.replace(/:[0-9]+$/u, ""));

/** Checks registration at authorization time. Code exchange binds the full chosen URI. */
export const matchesRegisteredRedirect = (
  client: {
    readonly applicationType: "native" | "web";
    readonly redirectUris: ReadonlyArray<string>;
  },
  uri: string,
): boolean => {
  if (client.redirectUris.includes(uri)) return true;

  if (
    client.applicationType !== "native" ||
    !nativeLoopback.test(uri) ||
    validateRedirectUri(uri) === null
  )
    return false;

  const callback = withoutLoopbackPort(uri);

  return client.redirectUris.some((registered) => withoutLoopbackPort(registered) === callback);
};

/** Canonical MCP resource URI for a door whose base URL is `baseUrl`: `<baseUrl>/mcp`. */
export const canonicalMcpResource = (baseUrl: string): string =>
  `${baseUrl.replace(/\/+$/u, "")}/mcp`;

/**
 * Normalizes a resource URI (RFC 8707) to `<origin><pathname>` without a trailing slash.
 * Rejects non-HTTP(S) URIs and any URI carrying a query, fragment, or embedded credentials.
 */
export const normalizeResourceUri = (raw: string): string | null => {
  if (raw.length === 0 || raw.length > REDIRECT_URI_MAX || raw.trim() !== raw) return null;

  const parsed = parseUrl(raw);

  if (
    parsed === null ||
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    return null;
  }

  const pathname = parsed.pathname.replace(/\/+$/u, "");

  return `${parsed.origin}${pathname}`;
};

/** Whether `requested` names the same canonical MCP resource as `expected`. */
export const matchesMcpResource = (requested: string, expected: string): boolean => {
  const left = normalizeResourceUri(requested);
  const right = normalizeResourceUri(expected);

  return left !== null && right !== null && left === right;
};

/** Whether `challenge` has the exact unpadded base64url SHA-256 shape required for S256 PKCE. */
export const isValidCodeChallenge = (challenge: string): boolean =>
  CODE_CHALLENGE_PATTERN.test(challenge);

/** Whether `verifier` satisfies RFC 7636 §4.1 syntax (43 to 128 unreserved characters). */
export const isValidCodeVerifier = (verifier: string): boolean =>
  CODE_VERIFIER_PATTERN.test(verifier);

/** Computes the RFC 7636 S256 PKCE challenge (`BASE64URL(SHA256(ASCII(verifier)))`). */
export const computeS256Challenge = async (verifier: string): Promise<string> =>
  toBase64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(verifier))));

/**
 * Parses an OAuth `scope` query parameter. Empty or omitted defaults to `["mcp"]`. Every token
 * must be `"mcp"` or one of Lar's credential scopes; any unknown token yields null.
 */
export const parseRequestedScopes = (raw: string | undefined): ReadonlyArray<string> | null => {
  if (raw === undefined || raw.trim() === "") return [OAUTH_MCP_SCOPE];

  const tokens = raw.trim().split(/\s+/u);
  const unique: Array<string> = [];

  for (const token of tokens) {
    const valid = OAUTH_ALLOWED_SCOPES.some((known) => known === token);

    if (!valid) return null;

    if (!unique.includes(token)) unique.push(token);
  }

  return unique.length === 0 ? [OAUTH_MCP_SCOPE] : unique;
};

/**
 * Cleans an unverified `client_name` from dynamic client registration for display. Strips control
 * characters, collapses whitespace, caps length, and falls back to `"MCP client"`.
 */
export const normalizeClientName = (raw: string | undefined): string => {
  const cleaned = stripControlChars(raw ?? "")
    .replaceAll(/\s+/gu, " ")
    .trim()
    .slice(0, CLIENT_NAME_MAX);

  return cleaned === "" ? "MCP client" : cleaned;
};

/** Appends OAuth callback parameters (`code`/`error`, `state`, etc.) to a verified `redirectUri`. */
export const buildCallbackRedirectUrl = (
  redirectUri: string,
  params: Readonly<Record<string, string | undefined>>,
): string => {
  const url = new URL(redirectUri);

  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) url.searchParams.set(key, value);
  }

  return url.toString();
};
