/**
 * React hooks over `shared-device.ts` for TV apps that support ADR 0006 shared-device pickers.
 */
import type { PlatformTileProof } from "@lar-media/sdk/promise";
import { usePlatform, usePlatformQuery } from "@lar-media/sdk/react";
import { useCallback, useEffect, useRef, useState } from "react";

import { describeFailure } from "./failure";
import type { UserId } from "./records";
import { approvedTileRedemption, openSharedTile, requestSharedApproval } from "./shared-device";
import type { PickerView, SharedPickerView, TileApprovalId } from "./shared-device";

/** Live shared-device picker state and tile actions for a TV screen. */
export interface SharedDevicePickerControls {
  /** The picker view from `core.devices.picker.show`, or null while loading or un-enrolled. */
  readonly picker: PickerView | null;
  /** True while opening a tile or requesting an approval. */
  readonly busy: boolean;
  /** User-facing message for the last failed unlock or approval attempt, or null. */
  readonly error: string | null;
  /** Clears the current error message. */
  readonly clearError: () => void;
  /** Opens a tile with an optional proof (code, password, or approval). */
  readonly openTile: (userId: UserId, proof?: PlatformTileProof) => Promise<boolean>;
  /** Requests approval on another signed-in device and remembers the target tile to auto-open. */
  readonly requestApproval: (
    ask: { readonly intent: "open"; readonly userId: UserId } | { readonly intent: "leave" },
    targetUserId: UserId,
  ) => Promise<TileApprovalId | null>;
}

/**
 * Subscribes to `core.devices.picker.show` when `deviceCode` is present and redeems approvals
 * automatically as soon as another signed-in device approves them.
 */
export const useSharedDevicePicker = (deviceCode: string | null): SharedDevicePickerControls => {
  const platform = usePlatform();

  const query = usePlatformQuery(
    platform.core.devices.picker.show,
    ...(deviceCode === null ? (["skip"] as const) : ([{ device: deviceCode }] as const)),
  );

  const picker: PickerView | null = query.status === "success" ? query.data : null;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [waitingForUser, setWaitingForUser] = useState<UserId | null>(null);
  const redeemingRef = useRef<TileApprovalId | null>(null);

  const clearError = useCallback(() => {
    setError(null);
  }, []);

  const openTile = useCallback(
    async (userId: UserId, proof?: PlatformTileProof): Promise<boolean> => {
      if (deviceCode === null) return false;

      setBusy(true);
      setError(null);

      try {
        await openSharedTile(platform, deviceCode, userId, proof);
        setWaitingForUser(null);

        return true;
      } catch (cause) {
        setError(describeFailure(cause));

        return false;
      } finally {
        setBusy(false);
      }
    },
    [platform, deviceCode],
  );

  const requestApproval = useCallback(
    async (
      ask: { readonly intent: "open"; readonly userId: UserId } | { readonly intent: "leave" },
      targetUserId: UserId,
    ): Promise<TileApprovalId | null> => {
      if (deviceCode === null) return null;

      setBusy(true);
      setError(null);

      try {
        const result = await requestSharedApproval(platform, deviceCode, ask);

        setWaitingForUser(targetUserId);

        return result.approvalId;
      } catch (cause) {
        setError(describeFailure(cause));

        return null;
      } finally {
        setBusy(false);
      }
    },
    [platform, deviceCode],
  );

  const sharedPicker: SharedPickerView | null = picker?.mode === "shared" ? picker : null;

  useEffect(() => {
    if (sharedPicker === null || waitingForUser === null) return;

    const approvedId = approvedTileRedemption(sharedPicker, waitingForUser);

    if (approvedId === null || redeemingRef.current === approvedId) return;

    redeemingRef.current = approvedId;
    void openTile(waitingForUser, { kind: "approval", approvalId: approvedId });
  }, [sharedPicker, waitingForUser, openTile]);

  return { picker, busy, error, clearError, openTile, requestApproval };
};
