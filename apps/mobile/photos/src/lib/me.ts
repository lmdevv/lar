import type { PlatformSdk } from "@lar-media/sdk/promise";

/** The signed-in person and what this session may do, as the core answers it. */
export type Me = Awaited<ReturnType<PlatformSdk["core"]["auth"]["sessions"]["current"]>>;

/** The name the person goes by: the one they chose, else their username. */
export const nameOf = (me: Pick<Me, "displayName" | "username">): string =>
  me.displayName ?? me.username;

/**
 * The letter on a person's avatar: the name's first character, uppercased. Characters outside the
 * Basic Multilingual Plane, such as emoji, stay whole.
 */
export const monogram = (name: string): string => {
  const first = name.trim().codePointAt(0);

  return first === undefined ? "" : String.fromCodePoint(first).toUpperCase();
};

/**
 * Something a session may or may not do, by the scopes it holds (ADR 0005):
 *
 * - `photos`: see the person's photos. A session signed in with a code may hold less (ADR 0032).
 * - `add`: upload photos.
 * - `devices`: approve another device's sign-in code, and add a device with a QR code.
 */
export type Capability = "photos" | "add" | "devices";

const SCOPES = {
  photos: "photos:read",
  add: "photos:edit",
  devices: "account",
} as const satisfies Record<Capability, Me["scopes"][number]>;

/** Whether the session of `me` may do `capability`. */
export const can = (me: Pick<Me, "scopes">, capability: Capability): boolean =>
  me.scopes.includes(SCOPES[capability]);
