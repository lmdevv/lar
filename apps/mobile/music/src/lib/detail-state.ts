import { describeFailure, isFailure } from "@lar-media/mobile-core/failure";
import type { Paged } from "@lar-media/mobile-core/pages";
import type { CallError } from "@lar-media/sdk/effect";
import { Predicate } from "effect";

/** Why a record can't be shown: it is gone for this viewer, or reading it failed. */
export type Unavailable =
  /** Deleted, unshared, access removed, or never theirs; the copy stays vague on purpose. */
  { readonly kind: "unavailable" } | { readonly kind: "failed"; readonly message: string };

/** Where a record stands for the viewer. */
export type DetailState<Detail> =
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly detail: Detail }
  | Unavailable;

/** What a failed read means for the page; `fallback` stands in for a failure without a reason. */
export const unavailableFrom = (
  error: Error,
  fallback = "Something went wrong. Try again.",
): Unavailable => {
  if (isFailure(error, "NotFound") || isFailure(error, "Forbidden")) return { kind: "unavailable" };

  // The core's own reason for a refusal; the screen's line for anything else, such as a dropped
  // connection, whose message was never meant for people.
  return Predicate.hasProperty(error, "_tag")
    ? { kind: "failed", message: describeFailure(error) }
    : { kind: "failed", message: fallback };
};

/** A settled read (`useReadSettled`) as a page state. */
export const detailStateOf = <Detail>(
  read: Detail | Error | undefined,
  fallback: string,
): DetailState<Detail> => {
  if (read === undefined) return { kind: "loading" };

  return read instanceof Error ? unavailableFrom(read, fallback) : { kind: "ready", detail: read };
};

/**
 * A failed page as the read a page joins. An answer this app couldn't read stays its own failure,
 * so the page describes it as it does a failed record: with the update line while the server runs
 * a newer release. Any other failure becomes a plain `Error`, which the page shows with its own
 * line.
 */
const pageFailure = ({ message, failure }: { message: string; failure: CallError }): Error =>
  Predicate.isTagged(failure, "ProtocolError") ? failure : new Error(message);

/** Every row of a paginated list as one read: an `Error` for a failed page, undefined until done. */
export const rowsRead = <Row>(paged: Paged<Row>): ReadonlyArray<Row> | Error | undefined => {
  if (paged.status === "failed") return pageFailure(paged);

  if (paged.status !== "ready") return undefined;

  if (paged.next.kind === "failed") return pageFailure(paged.next);

  return paged.next.kind === "done" ? paged.rows : undefined;
};
