import { platformUrlFor, signInUrlFor } from "@lar-media/sdk/promise";
import { Schema } from "effect";

const AccountEnv = Schema.Struct({
  VITE_PLATFORM_URL: Schema.optionalKey(Schema.String),
  VITE_MEDIA_BASE_URL: Schema.optionalKey(Schema.String),
  VITE_SIGN_IN_URL: Schema.optionalKey(Schema.String),
});

const ENV = Schema.decodeUnknownSync(AccountEnv)(import.meta.env);

const configuredMediaUrl = ENV.VITE_MEDIA_BASE_URL?.replace(/\/+$/u, "") ?? "";

/**
 * Where the media server answers: this client's own origin in production, where the server serves
 * it, or the configured address in development.
 */
export const MEDIA_BASE_URL =
  configuredMediaUrl === "" ? window.location.origin : configuredMediaUrl;

const configuredPlatformUrl = ENV.VITE_PLATFORM_URL ?? "";

/**
 * The core deployment this client talks to: `/convex` on this page's own address, where the
 * install serves it (ADR 0027), or the configured one in development.
 */
export const PLATFORM_URL =
  configuredPlatformUrl === "" ? platformUrlFor(window.location.origin) : configuredPlatformUrl;

const configuredSignInUrl = ENV.VITE_SIGN_IN_URL ?? "";

/**
 * Where this client signs in: the media server's sign-in boundary (ADR 0007), or the configured
 * one in development, where the stack runs the boundary alone (`scripts/dev-stack.sh`).
 */
export const SIGN_IN_URL =
  configuredSignInUrl === "" ? signInUrlFor(MEDIA_BASE_URL) : configuredSignInUrl;
