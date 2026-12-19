import type { PlatformSdk } from "./platform/promise";

type Guests = PlatformSdk["core"]["guests"];

type Me = Awaited<ReturnType<PlatformSdk["core"]["auth"]["sessions"]["current"]>>;

/** A guest link's input target, using the SDK's command contract. */
export type GuestTarget = Extract<
  Parameters<Guests["links"]["create"]>[0]["target"],
  { kind: "item" }
>;

type TitleId = Parameters<PlatformSdk["movies"]["titles"]["get"]>[0]["titleId"];

/** Shares the whole movie or series, independent of the selected file or episode. */
export const titleGuestTarget = (id: TitleId): GuestTarget => ({
  kind: "item",
  item: { domain: "movies", ref: { type: "title", id } },
});

/** A maker's list row contains metadata, never the link's secret address. */
export type GuestLinkRow = Awaited<ReturnType<Guests["links"]["list"]>>["page"][number];

/** Account queries and link creation require a person's account session. */
export const canQueryGuestLinks = (me: Pick<Me, "kind" | "role" | "scopes"> | undefined): boolean =>
  me !== undefined &&
  me.role !== "guest" &&
  me.kind !== "tile" &&
  me.kind !== "guest" &&
  me.kind !== "apiKey" &&
  me.scopes.includes("account");

/** Sharing requires both the server switch and the member's permission to share. */
export const guestLinksAllowed = (
  policy: Awaited<ReturnType<Guests["status"]>> | undefined,
): boolean => policy !== undefined && policy.enabled && policy.mayShare;

/** Whole days from 1 to 30; anything else is null. */
export const guestExpiryDays = (value: string): number | null => {
  const days = Number(value);

  return Number.isInteger(days) && days >= 1 && days <= 30 ? days : null;
};
