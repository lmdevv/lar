import { fail } from "./errors";

/**
 * The most play time one start keeps, a viewing's watched time or a listen's heard time. The
 * server keeps the player's count up to this and checks it against no clock: the player counts on
 * its monotonic clock, while the device's wall clock can be set at any moment and the server's can
 * step. No real start plays a day.
 */
export const MOST_PLAYED_MS = 24 * 60 * 60 * 1000;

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
