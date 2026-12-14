import { Context, Function } from "effect";

/** Signals a successful filesystem read to the current scan job, if any. */
export const ScanActivity = Context.Reference<() => void>("@lar-media/server/ScanActivity", {
  defaultValue: () => Function.constVoid,
});
