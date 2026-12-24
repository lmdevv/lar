/**
 * Shared-device picker, tile lock rules, and TV session phase derivation (ADR 0006).
 *
 * A shared device such as an Apple TV keeps its enrolled `dv_` device code across sign-outs and
 * calls `core.devices.picker.show` to list household users who opted in to shared devices. Opening
 * a tile calls `platform.session.openTile` with an optional proof (unlock code, password, or a
 * live phone approval).
 */
import type { PlatformSdk, PlatformTileProof } from "@lar-media/sdk/promise";

/** Session authentication status reported by `PlatformSdk["session"]["status"]`. */
export type AuthStatus = Awaited<ReturnType<PlatformSdk["session"]["status"]>>;

import type { UserId } from "./records";
import type { ServerConnection } from "./server";

/** Answer returned by `core.devices.picker.show`. */
export type PickerView = Awaited<ReturnType<PlatformSdk["core"]["devices"]["picker"]["show"]>>;

/** Shared-mode answer from `core.devices.picker.show`. */
export type SharedPickerView = Extract<PickerView, { readonly mode: "shared" }>;

/** One user tile on a shared device's picker. */
export type SharedPickerTile = SharedPickerView["tiles"][number];

/** Pending or settled approval shown by `core.devices.picker.show`. */
export type SharedPickerApproval = NonNullable<SharedPickerView["approval"]>;

/** Branded approval identifier from the platform SDK. */
export type TileApprovalId = SharedPickerApproval["approvalId"];

/** Which proof methods can open a locked tile on a shared device right now. */
export interface TileUnlockOptions {
  /** True when the tile opens without any proof. */
  readonly open: boolean;
  /** True when the user has an active unlock code (`code === "ready"`). */
  readonly canUseCode: boolean;
  /** True when the unlock code is temporarily disabled after wrong attempts (`code === "off"`). */
  readonly codeLockedOut: boolean;
  /** True when a password can unlock this tile. */
  readonly canUsePassword: boolean;
  /** True when requesting approval from another signed-in device can unlock this tile. */
  readonly canRequestApproval: boolean;
  /** Who can authorize opening the tile when locked. */
  readonly opensWith: "none" | "self" | "adult" | "self-or-adult";
}

/** The subset of `PlatformSdk` needed by shared-device tile operations. */
export interface SharedDevicePlatform {
  readonly session: Pick<PlatformSdk["session"], "openTile" | "signOut">;
  readonly core: {
    readonly devices: {
      readonly approvals: Pick<PlatformSdk["core"]["devices"]["approvals"], "request">;
    };
  };
}

/** Authenticated user summary shown when a TV session is ready. */
export interface ActiveTvUser {
  readonly userId: UserId;
  readonly username: string;
}

/** Single top-level phase for a TV app's connection, sign-in, and shared-device picker lifecycle. */
export type TvSessionPhase =
  | { readonly kind: "disconnected" }
  | { readonly kind: "joining" }
  | { readonly kind: "loading"; readonly server: ServerConnection }
  | { readonly kind: "unreachable"; readonly server: ServerConnection }
  | { readonly kind: "signedOut"; readonly server: ServerConnection }
  | {
      readonly kind: "picker";
      readonly server: ServerConnection;
      readonly deviceCode: string;
      readonly picker: SharedPickerView;
    }
  | {
      readonly kind: "ready";
      readonly server: ServerConnection;
      readonly mode: "personal" | "shared";
      readonly user: ActiveTvUser;
    };

/** Inputs to `deriveTvSessionPhase`. */
export interface TvSessionInputs {
  readonly connection: ServerConnection | null;
  readonly joining: boolean;
  readonly unreachable: boolean;
  readonly authStatus: AuthStatus | null;
  readonly signingIn: boolean;
  readonly deviceCode: string | null;
  readonly picker: PickerView | null;
  readonly activeUser: ActiveTvUser | null;
}

/**
 * Derives what proof methods are available to open `tile` right now.
 *
 * A tile with `lock.state === "open"` opens immediately. A locked tile always allows password and
 * phone approval; it allows an unlock code only when `tile.code === "ready"` and `opensWith`
 * permits self or adult code verification.
 */
export const tileUnlockOptions = (tile: SharedPickerTile): TileUnlockOptions => {
  if (tile.lock.state === "open") {
    return {
      open: true,
      canUseCode: false,
      codeLockedOut: false,
      canUsePassword: false,
      canRequestApproval: false,
      opensWith: "none",
    };
  }

  return {
    open: false,
    canUseCode: tile.code === "ready",
    codeLockedOut: tile.code === "off",
    canUsePassword: true,
    canRequestApproval: true,
    opensWith: tile.lock.opensWith,
  };
};

/**
 * Whether `picker`'s active `approval` is already approved and ready to redeem for `targetUserId`.
 */
export const approvedTileRedemption = (
  picker: SharedPickerView,
  targetUserId: UserId,
): TileApprovalId | null => {
  const { approval } = picker;

  if (approval === null || approval.state !== "approved") return null;

  if (approval.intent === "open" && approval.userId === targetUserId) {
    return approval.approvalId;
  }

  if (approval.intent === "leave") {
    return approval.approvalId;
  }

  return null;
};

/**
 * Whether leaving the current tile on `picker` requires an adult's approval (a kid currently holds
 * the shared device).
 */
export const isKidHoldingDevice = (picker: SharedPickerView): boolean => {
  if (picker.holder === null) return false;

  const holder = picker.tiles.find((tile) => tile.userId === picker.holder);

  return holder?.kid === true;
};

/**
 * Opens `tile` on the shared device identified by `deviceCode`, supplying `proof` when the tile is
 * locked.
 */
export const openSharedTile = async (
  platform: SharedDevicePlatform,
  deviceCode: string,
  userId: UserId,
  proof?: PlatformTileProof,
): Promise<void> => {
  await platform.session.openTile(
    proof === undefined ? { device: deviceCode, userId } : { device: deviceCode, userId, proof },
  );
};

/**
 * Requests approval from another signed-in device to open a locked tile (`intent: "open"`) or let
 * a kid leave their tile (`intent: "leave"`).
 */
export const requestSharedApproval = async (
  platform: SharedDevicePlatform,
  deviceCode: string,
  ask: { readonly intent: "open"; readonly userId: UserId } | { readonly intent: "leave" },
): Promise<{ readonly approvalId: TileApprovalId; readonly expiresAt: number }> =>
  platform.core.devices.approvals.request({ device: deviceCode, ask });

/**
 * Derives the TV app's single lifecycle phase from its connection, auth, and shared-device picker
 * state.
 */
export const deriveTvSessionPhase = (inputs: TvSessionInputs): TvSessionPhase => {
  if (inputs.joining) return { kind: "joining" };

  if (inputs.connection === null) return { kind: "disconnected" };

  if (inputs.unreachable) return { kind: "unreachable", server: inputs.connection };

  if (inputs.signingIn || inputs.authStatus === null || inputs.authStatus === "loading") {
    return { kind: "loading", server: inputs.connection };
  }

  if (inputs.authStatus === "signedIn") {
    if (inputs.activeUser === null) return { kind: "loading", server: inputs.connection };

    return {
      kind: "ready",
      server: inputs.connection,
      mode: inputs.picker?.mode === "shared" ? "shared" : "personal",
      user: inputs.activeUser,
    };
  }

  if (inputs.deviceCode !== null && inputs.picker?.mode === "shared") {
    return {
      kind: "picker",
      server: inputs.connection,
      deviceCode: inputs.deviceCode,
      picker: inputs.picker,
    };
  }

  return { kind: "signedOut", server: inputs.connection };
};
