import type { CallUsage } from "./admin";

/** Convex's per-call limits (ADR 0013). */
export const READS_MAX = 32_000;

export const WRITES_MAX = 16_000;

export const BYTES_MAX = 16 * 1024 * 1024;

/** Whether every logged call committed inside Convex's per-call read, write, and byte limits. */
export const withinLimits = (usage: ReadonlyArray<CallUsage>): boolean =>
  usage.length > 0 &&
  usage.every(
    (call) =>
      call.committed &&
      call.reads < READS_MAX &&
      call.bytes < BYTES_MAX &&
      call.writes < WRITES_MAX,
  );
