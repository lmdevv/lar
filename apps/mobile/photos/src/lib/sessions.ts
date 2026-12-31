import type { PlatformSdk } from "@lar-media/sdk/promise";

/** One of the person's signed-in browsers, apps, or devices, as the core lists them. */
export type Session = Awaited<
  ReturnType<PlatformSdk["core"]["auth"]["sessions"]["list"]>
>["page"][number];

/**
 * The signed-in devices to list: this one first, the rest newest first as the core lists them. API
 * keys' sign-ins are left out, since signing one out lasts only until the key's next use.
 */
export const listedSessions = (sessions: ReadonlyArray<Session>): ReadonlyArray<Session> => [
  ...sessions.filter((session) => session.current),
  ...sessions.filter((session) => !session.current && session.kind !== "apiKey"),
];

/** A device's name: the one it gave, or how it signed in when it gave none. */
export const sessionName = (session: Pick<Session, "name">): string =>
  session.name ?? "Password sign-in";

/**
 * When a device signed in, in the person's own words for dates, such as `Signed in Oct 2, 2026`;
 * `This iPhone` for the one in hand.
 *
 * @param here - What the app runs on.
 */
export const sessionLine = (
  session: Pick<Session, "current" | "signedInAt">,
  here: "iPhone" | "iPad",
): string =>
  session.current
    ? `This ${here}`
    : `Signed in ${new Date(session.signedInAt).toLocaleDateString(undefined, { dateStyle: "medium" })}`;
