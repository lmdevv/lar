import type { PhotoDetail } from "@lar-media/photos-core/details";
import { isFailure } from "@lar-media/photos-core/failure";
import type { QueryState } from "@lar-media/sdk/react";

/** What the server tells of the open photo. */
export interface Shown {
  /** Null until it has answered, and once the photo is gone. */
  readonly detail: PhotoDetail | null;
  /** Whether the photo is gone, as far as this person may see. */
  readonly isGone: boolean;
}

/** What an answer tells. A photo is gone only when the server says so, and not when it is away. */
export const shownOf = (read: QueryState<PhotoDetail>): Shown => ({
  detail: read.status === "success" ? read.data : null,
  isGone: read.status === "error" && isFailure(read.error, "NotFound"),
});
