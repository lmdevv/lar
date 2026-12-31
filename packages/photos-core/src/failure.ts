import type { CommandError } from "@lar-media/contracts/errors";
import { Predicate } from "effect";

/** The tag of an expected command failure, such as `NotFound`. */
export type FailureTag = CommandError["_tag"];

/** Whether `cause` is the expected command failure tagged `tag`. */
export const isFailure = (cause: unknown, tag: FailureTag): boolean =>
  Predicate.isTagged(cause, tag);

/** A client's line for any failure of a command, such as its own `describeFailure`. */
export type DescribeFailure = (cause: unknown) => string;
