/**
 * Shared-device picker, tile lock rules, and TV session phase derivation (ADR 0006).
 *
 * A shared device such as an Apple TV keeps its enrolled `dv_` device code across sign-outs and
 * calls `core.devices.picker.show` to list household users who opted in to shared devices. Opening
 * a tile calls `platform.session.openTile` with an optional proof (unlock code, password, or a
 * live phone approval).
 */
import type { PlatformSdk, PlatformTileProof } from "@lar-media/sdk/promise";

import type { UserId } from "./records";
import type { ServerConnection } from "./server";

/** Session authentication status reported by `PlatformSdk["session"]["status"]`. */
export type AuthStatus = Awaited<ReturnType<PlatformSdk["session"]["status"]>>;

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

/** Status of the live `core.devices.picker.show` query subscription. */
export type PickerQueryStatus = "idle" | "loading" | "ready" | "notFound" | "error";

/** Approval request currently awaited on a specific shared device. */
export interface PendingTileApproval {
  readonly deviceCode: string;
  readonly approvalId: TileApprovalId;
  readonly intent: "open" | "leave";
  readonly targetUserId: UserId;
  readonly expiresAt: number;
  /** Whether the picker has listed this approval; the request can answer before the picker does. */
  readonly listed: boolean;
}

/** What the picker UI should do next given the live `picker` snapshot and an awaited approval. */
export type PendingApprovalResolution =
  | { readonly kind: "wait" }
  | { readonly kind: "redeem-open"; readonly approvalId: TileApprovalId; readonly userId: UserId }
  | { readonly kind: "leave-released"; readonly userId: UserId }
  | { readonly kind: "denied" }
  | { readonly kind: "expired" }
  /** The person whose tile was asked for is no longer on the picker. */
  | { readonly kind: "gone" };

/** Which proof methods and provers can unlock a tile on a shared device right now. */
export interface TileUnlockOptions {
  /** True when the tile opens without any proof. */
  readonly open: boolean;
  /** The approval intent Convex accepts for this lock, or null when open. */
  readonly approvalIntent: "open" | "leave" | null;
  /** Users whose password or unlock code Convex accepts to lift this lock. */
  readonly eligibleProvers: ReadonlyArray<SharedPickerTile>;
  /** Eligible provers who currently have an active unlock code (`code === "ready"`). */
  readonly codeProvers: ReadonlyArray<SharedPickerTile>;
  /** True when at least one eligible prover has an active unlock code. */
  readonly canUseCode: boolean;
  /**
   * True when no eligible prover has a ready code and at least one eligible prover's code is
   * locked out (`code === "off"`).
   */
  readonly codeLockedOut: boolean;
  /** True when at least one eligible prover can unlock this tile with a password. */
  readonly canUsePassword: boolean;
  /** True when requesting approval from another signed-in device can lift this lock. */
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
      readonly mode: "personal" | "shared" | "unknown";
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
  readonly pickerStatus: PickerQueryStatus;
  readonly picker: PickerView | null;
  readonly activeUser: ActiveTvUser | null;
}

const proversFor = (
  tile: SharedPickerTile,
  tiles: ReadonlyArray<SharedPickerTile>,
  opensWith: "self" | "adult" | "self-or-adult",
): ReadonlyArray<SharedPickerTile> => {
  if (opensWith === "self") return [tile];

  if (opensWith === "adult") return tiles.filter((candidate) => !candidate.kid);

  return tiles.filter((candidate) => candidate.userId === tile.userId || !candidate.kid);
};

/**
 * Derives what proof methods, eligible provers, and approval intent Convex accepts for `tile`.
 *
 * When a kid holds the shared device (`opensWith === "adult"`), Convex requires an adult prover
 * for password/code proofs and requires a `"leave"` approval rather than an `"open"` approval.
 */
export const tileUnlockOptions = (
  tile: SharedPickerTile,
  tiles: ReadonlyArray<SharedPickerTile>,
): TileUnlockOptions => {
  if (tile.lock.state === "open") {
    return {
      open: true,
      approvalIntent: null,
      eligibleProvers: [],
      codeProvers: [],
      canUseCode: false,
      codeLockedOut: false,
      canUsePassword: false,
      canRequestApproval: false,
      opensWith: "none",
    };
  }

  const eligibleProvers = proversFor(tile, tiles, tile.lock.opensWith);
  const codeProvers = eligibleProvers.filter((candidate) => candidate.code === "ready");
  const canUseCode = codeProvers.length > 0;

  const codeLockedOut =
    !canUseCode && eligibleProvers.some((candidate) => candidate.code === "off");

  return {
    open: false,
    approvalIntent: tile.lock.opensWith === "adult" ? "leave" : "open",
    eligibleProvers,
    codeProvers,
    canUseCode,
    codeLockedOut,
    canUsePassword: eligibleProvers.length > 0,
    canRequestApproval: true,
    opensWith: tile.lock.opensWith,
  };
};

/**
 * Resolves the state of `waiting` against the latest `picker` snapshot for the same device.
 *
 * - An `"open"` approval transitions to `"redeem-open"` when `state` is `"approved"` or
 *   `"redeemed"` (Convex `tiles:open` replays an already-redeemed approval idempotently after a
 *   dropped response) while unexpired and matching `approvalId` and `targetUserId`.
 * - A `"leave"` approval never redeems as an `"open"` proof: once approved (or once `picker.holder`
 *   clears), the kid's hold is already released and the caller can re-evaluate the target tile.
 * - An approval that `picker` listed and then dropped, as it does once its person signs out
 *   everywhere, is `"expired"` whatever time it had left.
 * - A target that left `picker`, as a suspended or deleted person does, ends the wait.
 */
export const resolvePendingApproval = (
  picker: SharedPickerView,
  deviceCode: string,
  waiting: PendingTileApproval,
  now: number,
): PendingApprovalResolution => {
  if (waiting.deviceCode !== deviceCode) return { kind: "wait" };

  if (!picker.tiles.some((tile) => tile.userId === waiting.targetUserId)) return { kind: "gone" };

  if (waiting.intent === "leave" && picker.holder === null) {
    return { kind: "leave-released", userId: waiting.targetUserId };
  }

  const { approval } = picker;

  if (approval === null || approval.approvalId !== waiting.approvalId) {
    return waiting.listed || waiting.expiresAt <= now ? { kind: "expired" } : { kind: "wait" };
  }

  if (approval.state === "denied") return { kind: "denied" };

  if (approval.expiresAt <= now) return { kind: "expired" };

  if (waiting.intent === "leave") {
    return approval.state === "approved" || approval.state === "redeemed"
      ? { kind: "leave-released", userId: waiting.targetUserId }
      : { kind: "wait" };
  }

  if (
    approval.intent === "open" &&
    approval.userId === waiting.targetUserId &&
    (approval.state === "approved" || approval.state === "redeemed")
  ) {
    return { kind: "redeem-open", approvalId: approval.approvalId, userId: waiting.targetUserId };
  }

  return { kind: "wait" };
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
 * Opens `userId`'s tile on the shared device identified by `deviceCode`, supplying `proof` when
 * the tile is locked.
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

  if (inputs.deviceCode !== null && inputs.pickerStatus === "loading") {
    return { kind: "loading", server: inputs.connection };
  }

  if (inputs.deviceCode !== null && inputs.pickerStatus === "notFound") {
    return { kind: "signedOut", server: inputs.connection };
  }

  if (inputs.authStatus === "signedIn") {
    if (inputs.activeUser === null) return { kind: "loading", server: inputs.connection };

    const mode =
      inputs.picker?.mode === "shared"
        ? "shared"
        : inputs.deviceCode !== null && inputs.pickerStatus === "error"
          ? "unknown"
          : "personal";

    return {
      kind: "ready",
      server: inputs.connection,
      mode,
      user: inputs.activeUser,
    };
  }

  if (inputs.deviceCode !== null && inputs.pickerStatus === "error") {
    return { kind: "unreachable", server: inputs.connection };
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
