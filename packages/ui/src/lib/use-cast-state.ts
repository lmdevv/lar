import { useCallback, useSyncExternalStore } from "react";

/** The Cast SDK's cast states. */
export type CastState = "NO_DEVICES_AVAILABLE" | "NOT_CONNECTED" | "CONNECTING" | "CONNECTED";

/** The part of the Cast SDK framework object {@link useCastState} reads. */
export interface CastStateSdk {
  readonly framework: {
    readonly CastContextEventType: {
      readonly CAST_STATE_CHANGED: string;
    };
  };
}

/** The part of the Cast context {@link useCastState} reads and subscribes to. */
export interface CastStateContext {
  getCastState(): string;
  addEventListener(type: string, handler: () => void): void;
  removeEventListener(type: string, handler: () => void): void;
}

const CAST_STATES: ReadonlySet<string> = new Set([
  "NO_DEVICES_AVAILABLE",
  "NOT_CONNECTED",
  "CONNECTING",
  "CONNECTED",
]);

const isCastState = (state: string): state is CastState => CAST_STATES.has(state);

const NO_SUBSCRIPTION = (): (() => void) => () => undefined;

/** The cast state of `context`, following its changes. */
export const useCastState = (
  sdk: CastStateSdk | null,
  context: CastStateContext | null,
): CastState => {
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (sdk === null || context === null) return () => undefined;
      const type = sdk.framework.CastContextEventType.CAST_STATE_CHANGED;

      context.addEventListener(type, onChange);

      return () => context.removeEventListener(type, onChange);
    },
    [sdk, context],
  );

  const read = (): CastState => {
    const state = context?.getCastState() ?? "NO_DEVICES_AVAILABLE";

    return isCastState(state) ? state : "NO_DEVICES_AVAILABLE";
  };

  return useSyncExternalStore(sdk === null ? NO_SUBSCRIPTION : subscribe, read, read);
};
