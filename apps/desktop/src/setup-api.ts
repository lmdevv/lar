import { Predicate } from "effect";

import type { FindServerFailure } from "./server-address";

/** The IPC channels of the setup page's calls, which the app answers only from that page. */
export const SETUP_CHANNELS = {
  connect: "lar-setup:connect",
  retry: "lar-setup:retry",
  changeServer: "lar-setup:change-server",
} as const;

/** What connecting from the setup page found: the server, which the window then loads, or why not. */
export type ConnectAnswer =
  | { readonly ok: true }
  | { readonly ok: false; readonly failure: FindServerFailure };

const FAILURES: ReadonlySet<unknown> = new Set([
  "invalid",
  "unreachable",
] as const satisfies ReadonlyArray<FindServerFailure>);

/**
 * Whether an answer that crossed IPC is a {@link ConnectAnswer}. A hand check rather than a schema
 * keeps the preload, which every page of the server loads, a few kilobytes.
 */
export const isConnectAnswer = (value: unknown): value is ConnectAnswer =>
  Predicate.hasProperty(value, "ok") &&
  (value.ok === true ||
    (value.ok === false && Predicate.hasProperty(value, "failure") && FAILURES.has(value.failure)));

/**
 * What the setup page asks of the app, as `window.larSetup`. The preload exposes it only to the
 * setup page, never to the server's pages.
 */
export interface LarSetup {
  /** Looks for the Lar server that typed text names, and loads it when found. */
  readonly connect: (text: string) => Promise<ConnectAnswer>;
  /** Loads the saved server again. */
  readonly retry: () => Promise<void>;
  /** Shows the setup page's address field, filled in with the saved server. */
  readonly changeServer: () => Promise<void>;
}

declare global {
  interface Window {
    /** The setup page's calls to the app; absent outside the setup page. */
    readonly larSetup?: LarSetup;
  }
}
