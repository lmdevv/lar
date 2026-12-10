import { fail } from "./errors";

/** `value` as a clock offset: whole milliseconds, either way; refuses anything else. */
export const clockOffset = (value: number): number =>
  Number.isSafeInteger(value)
    ? value
    : fail("invalid_args", "Clock offsets are whole milliseconds");

/**
 * How far the server's clock runs ahead of a device's for the times one call carries: the offset
 * the device measured (`measureClockOffset` in the SDK), or for an app build that sends only its
 * clock as it sent the call, the time since then, which also counts the call's wait for delivery.
 * Refuses a call that sends neither.
 */
export const deviceSkew = (
  { clockOffsetMs, sentAt }: { readonly clockOffsetMs?: number; readonly sentAt?: number },
  now: number,
): number => {
  if (clockOffsetMs !== undefined) return clockOffset(clockOffsetMs);

  if (sentAt === undefined) return fail("invalid_args", "Send clockOffsetMs");

  return Number.isSafeInteger(sentAt) && sentAt >= 0
    ? now - sentAt
    : fail("invalid_args", "Send times are whole milliseconds, 0 or more");
};
