import { platformUrlFor, signInUrlFor } from "@lar-media/sdk/promise";

/** What the addresses read from a build's `import.meta.env`. Every client may leave them out. */
interface AddressSettings {
  /** The build's mode, which every Vite build has. */
  readonly MODE: string;
  readonly VITE_PLATFORM_URL?: string;
  readonly VITE_MEDIA_BASE_URL?: string;
  readonly VITE_SIGN_IN_URL?: string;
}

/** Where a web client sends its requests. */
export interface WebAddresses {
  /** Where artwork and media requests go: the configured media service, or the page's origin. */
  readonly media: string;
  /**
   * The core deployment the client talks to, the same one the account client at `/` uses:
   * `/convex` on the page's own address, where the install serves it (ADR 0027), or the configured
   * one in development.
   */
  readonly platform: string;
  /**
   * Where the client signs in: the media server's sign-in boundary (ADR 0007), or the configured
   * one in development, where the stack runs the boundary alone (`scripts/dev-stack.sh`).
   */
  readonly signIn: string;
}

/**
 * Reads a web client's addresses from its build's `import.meta.env`. The page's own origin is read
 * only where an address is not configured, so code outside a browser can configure them all.
 */
export const webAddresses = (settings: AddressSettings): WebAddresses => {
  const configuredMedia = settings.VITE_MEDIA_BASE_URL?.replace(/\/+$/u, "") ?? "";
  const configuredPlatform = settings.VITE_PLATFORM_URL ?? "";
  const configuredSignIn = settings.VITE_SIGN_IN_URL ?? "";
  const media = configuredMedia === "" ? window.location.origin : configuredMedia;

  return {
    media,
    platform:
      configuredPlatform === "" ? platformUrlFor(window.location.origin) : configuredPlatform,
    signIn: configuredSignIn === "" ? signInUrlFor(media) : configuredSignIn,
  };
};
