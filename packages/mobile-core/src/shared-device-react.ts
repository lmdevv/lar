/**
 * React hooks over `shared-device.ts` for TV apps that support ADR 0006 shared-device pickers.
 */
import type { PlatformTileProof } from "@lar-media/sdk/promise";
import { usePlatform, usePlatformQuery } from "@lar-media/sdk/react";
import { useCallback, useEffect, useRef, useState } from "react";

import { describeFailure, isFailure } from "./failure";
import type { UserId } from "./records";
import { openSharedTile, requestSharedApproval, resolvePendingApproval } from "./shared-device";
import type {
  PendingTileApproval,
  PickerQueryStatus,
  PickerView,
  SharedPickerView,
  TileApprovalId,
} from "./shared-device";

/** Live shared-device picker state and tile actions for a TV screen. */
export interface SharedDevicePickerControls {
  /** Subscription status of `core.devices.picker.show`. */
  readonly pickerStatus: PickerQueryStatus;
  /** The picker view from `core.devices.picker.show`, or null while loading, idle, or errored. */
  readonly picker: PickerView | null;
  /** Retries the picker query after a query error. */
  readonly retryPicker: () => void;
  /** Currently awaited approval on this device, or null. */
  readonly pendingApproval: PendingTileApproval | null;
  /** True while opening a tile or requesting an approval. */
  readonly busy: boolean;
  /** User-facing message for the last failed unlock, approval, or picker query, or null. */
  readonly error: string | null;
  /** Clears the current error message. */
  readonly clearError: () => void;
  /**
   * Stops the unlock under way, locally: a request, an approval, or a tile that answers later is
   * dropped, and a tile that opened anyway is signed out.
   */
  readonly cancelApprovalWait: () => void;
  /** Opens a tile with an optional proof (code, password, or approval). */
  readonly openTile: (userId: UserId, proof?: PlatformTileProof) => Promise<boolean>;
  /** Requests approval on another signed-in device and tracks it scoped to this `deviceCode`. */
  readonly requestApproval: (
    ask: { readonly intent: "open"; readonly userId: UserId } | { readonly intent: "leave" },
    targetUserId: UserId,
  ) => Promise<TileApprovalId | null>;
  /** Explicitly retries redeeming the current approved `open` approval after a transient failure. */
  readonly retryPendingApproval: () => Promise<boolean>;
}

/**
 * Subscribes to `core.devices.picker.show` when `deviceCode` is present, exposes query status and
 * retry, drops in-flight requests when `deviceCode` changes or the person backs out, and redeems approved `open`
 * approvals automatically while handling `leave` releases without invalid `open` proofs.
 */
export const useSharedDevicePicker = (deviceCode: string | null): SharedDevicePickerControls => {
  const platform = usePlatform();

  const query = usePlatformQuery(
    platform.core.devices.picker.show,
    ...(deviceCode === null ? (["skip"] as const) : ([{ device: deviceCode }] as const)),
  );

  const pickerStatus: PickerQueryStatus =
    deviceCode === null
      ? "idle"
      : query.status === "success"
        ? "ready"
        : query.status === "error"
          ? isFailure(query.error, "NotFound")
            ? "notFound"
            : "error"
          : "loading";

  const picker: PickerView | null = query.status === "success" ? query.data : null;

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pendingApproval, setPendingApproval] = useState<PendingTileApproval | null>(null);
  const [expiryTick, setExpiryTick] = useState(0);
  /** Bumped when the device changes or the person backs out, so answers to older asks are dropped. */
  const askGenRef = useRef(0);
  const autoAttemptedRef = useRef<string | null>(null);
  const openQueueRef = useRef<Promise<unknown>>(Promise.resolve());

  useEffect(() => {
    askGenRef.current += 1;
    autoAttemptedRef.current = null;
    setPendingApproval(null);
    setError(null);
    setBusy(false);
  }, [deviceCode]);

  useEffect(() => {
    if (pendingApproval === null) return undefined;

    const remainingMs = Math.max(0, pendingApproval.expiresAt - Date.now());

    const timer = setTimeout(() => {
      setExpiryTick((tick) => tick + 1);
    }, remainingMs);

    return () => clearTimeout(timer);
  }, [pendingApproval]);

  const retryPicker = useCallback(() => {
    if (query.status === "error") query.retry();
  }, [query]);

  const clearError = useCallback(() => {
    setError(null);
  }, []);

  const cancelApprovalWait = useCallback(() => {
    askGenRef.current += 1;
    autoAttemptedRef.current = null;
    setPendingApproval(null);
    setBusy(false);
  }, []);

  const openTile = useCallback(
    async (userId: UserId, proof?: PlatformTileProof): Promise<boolean> => {
      if (deviceCode === null) return false;

      const gen = askGenRef.current;

      // Busy from the press: an earlier tile that is still answering holds the queue.
      setBusy(true);
      setError(null);

      const run = async (): Promise<boolean> => {
        if (askGenRef.current !== gen) return false;

        try {
          await openSharedTile(platform, deviceCode, userId, proof);

          if (askGenRef.current !== gen) {
            await platform.session.signOut().catch(() => undefined);

            return false;
          }

          autoAttemptedRef.current = null;
          setPendingApproval(null);

          return true;
        } catch (cause) {
          if (askGenRef.current !== gen) return false;

          setError(describeFailure(cause));

          return false;
        } finally {
          if (askGenRef.current === gen) setBusy(false);
        }
      };

      const next = openQueueRef.current.then(run, run);

      openQueueRef.current = next;

      return next;
    },
    [platform, deviceCode],
  );

  const requestApproval = useCallback(
    async (
      ask: { readonly intent: "open"; readonly userId: UserId } | { readonly intent: "leave" },
      targetUserId: UserId,
    ): Promise<TileApprovalId | null> => {
      if (deviceCode === null) return null;

      const gen = askGenRef.current;

      setBusy(true);
      setError(null);

      try {
        const result = await requestSharedApproval(platform, deviceCode, ask);

        if (askGenRef.current !== gen) return null;

        autoAttemptedRef.current = null;
        setPendingApproval({
          deviceCode,
          approvalId: result.approvalId,
          intent: ask.intent,
          targetUserId,
          expiresAt: result.expiresAt,
          listed: false,
        });

        return result.approvalId;
      } catch (cause) {
        if (askGenRef.current !== gen) return null;

        setError(describeFailure(cause));

        return null;
      } finally {
        if (askGenRef.current === gen) setBusy(false);
      }
    },
    [platform, deviceCode],
  );

  const sharedPicker: SharedPickerView | null = picker?.mode === "shared" ? picker : null;

  const retryPendingApproval = useCallback(async (): Promise<boolean> => {
    if (deviceCode === null || sharedPicker === null || pendingApproval === null) return false;

    const resolution = resolvePendingApproval(
      sharedPicker,
      deviceCode,
      pendingApproval,
      Date.now(),
    );

    if (resolution.kind !== "redeem-open") return false;

    return openTile(resolution.userId, { kind: "approval", approvalId: resolution.approvalId });
  }, [deviceCode, sharedPicker, pendingApproval, openTile]);

  useEffect(() => {
    if (deviceCode === null || sharedPicker === null || pendingApproval === null) return;

    if (
      !pendingApproval.listed &&
      sharedPicker.approval?.approvalId === pendingApproval.approvalId
    ) {
      setPendingApproval({ ...pendingApproval, listed: true });

      return;
    }

    const resolution = resolvePendingApproval(
      sharedPicker,
      deviceCode,
      pendingApproval,
      Date.now(),
    );

    switch (resolution.kind) {
      case "wait":
        return;
      case "denied":
        autoAttemptedRef.current = null;
        setPendingApproval(null);
        setError("Approval was denied.");

        return;
      case "expired":
        autoAttemptedRef.current = null;
        setPendingApproval(null);
        setError("Approval expired. Request a new one to try again.");

        return;
      case "gone":
        autoAttemptedRef.current = null;
        setPendingApproval(null);

        return;
      case "leave-released": {
        const attemptKey = `${deviceCode}:leave:${pendingApproval.approvalId}`;

        if (autoAttemptedRef.current === attemptKey) return;

        autoAttemptedRef.current = attemptKey;
        setPendingApproval(null);

        const target = sharedPicker.tiles.find((tile) => tile.userId === resolution.userId);

        if (target?.lock.state === "open") {
          void openTile(resolution.userId);
        }

        return;
      }

      case "redeem-open": {
        const attemptKey = `${deviceCode}:open:${resolution.approvalId}`;

        if (autoAttemptedRef.current === attemptKey) return;

        autoAttemptedRef.current = attemptKey;
        void openTile(resolution.userId, { kind: "approval", approvalId: resolution.approvalId });

        return;
      }
    }
  }, [deviceCode, sharedPicker, pendingApproval, openTile, expiryTick]);

  const queryError =
    query.status === "error" && pickerStatus !== "notFound" ? describeFailure(query.error) : null;

  return {
    pickerStatus,
    picker,
    retryPicker,
    pendingApproval,
    busy,
    error: error ?? queryError,
    clearError,
    cancelApprovalWait,
    openTile,
    requestApproval,
    retryPendingApproval,
  };
};
