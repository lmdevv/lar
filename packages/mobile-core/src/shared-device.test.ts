import { Brand } from "effect";
import { describe, expect, it } from "vitest";

import { memoryKeychain } from "./keychain";
import { readSharedServer, writeSharedServer } from "./records";
import type { UserId } from "./records";
import type { ServerConnection } from "./server";
import {
  approvedTileRedemption,
  deriveTvSessionPhase,
  isKidHoldingDevice,
  openSharedTile,
  requestSharedApproval,
  tileUnlockOptions,
} from "./shared-device";
import type {
  SharedDevicePlatform,
  SharedPickerTile,
  SharedPickerView,
  TileApprovalId,
} from "./shared-device";

const asUserId = Brand.nominal<UserId>();

const asDeviceId = Brand.nominal<SharedPickerView["deviceId"]>();

const asApprovalId = Brand.nominal<TileApprovalId>();

const SERVER: ServerConnection = {
  mediaUrl: "http://cinema.test",
  convexUrl: "http://cinema.test/convex",
  moviesUrl: "http://cinema.test/movies",
};

const aikoId = asUserId("u_aiko");

const kidId = asUserId("u_kid");

const openTile: SharedPickerTile = {
  userId: kidId,
  username: "kids",
  kid: true,
  code: "none",
  lock: { state: "open" },
};

const lockedCodeTile: SharedPickerTile = {
  userId: aikoId,
  username: "aiko",
  kid: false,
  code: "ready",
  lock: { state: "locked", because: ["kid-listed"], opensWith: "self" },
};

const lockedOffTile: SharedPickerTile = {
  userId: aikoId,
  username: "aiko",
  kid: false,
  code: "off",
  lock: { state: "locked", because: ["admin-rule"], opensWith: "self-or-adult" },
};

const sharedPicker = (overrides: Partial<SharedPickerView> = {}): SharedPickerView => ({
  deviceId: asDeviceId("d_tv"),
  name: "Living Room Apple TV",
  mode: "shared",
  holder: null,
  tiles: [lockedCodeTile, openTile],
  approval: null,
  ...overrides,
});

describe("shared server record", () => {
  it("stores, reads, and clears the shared server address", () => {
    const shared = memoryKeychain();

    expect(readSharedServer(shared)).toBeNull();
    writeSharedServer(shared, "http://cinema.test");
    expect(readSharedServer(shared)).toBe("http://cinema.test");
    writeSharedServer(shared, null);
    expect(readSharedServer(shared)).toBeNull();
  });
});

describe("tileUnlockOptions", () => {
  it("opens unlocked tiles without any proof", () => {
    expect(tileUnlockOptions(openTile)).toEqual({
      open: true,
      canUseCode: false,
      codeLockedOut: false,
      canUsePassword: false,
      canRequestApproval: false,
      opensWith: "none",
    });
  });

  it("allows code, password, and approval when unlock code is ready", () => {
    expect(tileUnlockOptions(lockedCodeTile)).toEqual({
      open: false,
      canUseCode: true,
      codeLockedOut: false,
      canUsePassword: true,
      canRequestApproval: true,
      opensWith: "self",
    });
  });

  it("flags lockout when unlock code is off after too many attempts", () => {
    expect(tileUnlockOptions(lockedOffTile)).toEqual({
      open: false,
      canUseCode: false,
      codeLockedOut: true,
      canUsePassword: true,
      canRequestApproval: true,
      opensWith: "self-or-adult",
    });
  });
});

describe("shared device picker helpers", () => {
  it("detects when a kid currently holds the shared device", () => {
    expect(isKidHoldingDevice(sharedPicker({ holder: null }))).toBe(false);
    expect(isKidHoldingDevice(sharedPicker({ holder: aikoId }))).toBe(false);
    expect(isKidHoldingDevice(sharedPicker({ holder: kidId }))).toBe(true);
  });

  it("returns the approval id only when an approval is approved for the target or leave", () => {
    const id = asApprovalId("app_1");

    expect(approvedTileRedemption(sharedPicker(), aikoId)).toBeNull();

    expect(
      approvedTileRedemption(
        sharedPicker({
          approval: {
            approvalId: id,
            intent: "open",
            userId: aikoId,
            state: "pending",
            expiresAt: 1000,
          },
        }),
        aikoId,
      ),
    ).toBeNull();

    expect(
      approvedTileRedemption(
        sharedPicker({
          approval: {
            approvalId: id,
            intent: "open",
            userId: aikoId,
            state: "approved",
            expiresAt: 1000,
          },
        }),
        aikoId,
      ),
    ).toBe(id);

    expect(
      approvedTileRedemption(
        sharedPicker({
          approval: {
            approvalId: id,
            intent: "open",
            userId: kidId,
            state: "approved",
            expiresAt: 1000,
          },
        }),
        aikoId,
      ),
    ).toBeNull();

    expect(
      approvedTileRedemption(
        sharedPicker({
          approval: {
            approvalId: id,
            intent: "leave",
            userId: kidId,
            state: "approved",
            expiresAt: 1000,
          },
        }),
        aikoId,
      ),
    ).toBe(id);
  });

  it("forwards openSharedTile and requestSharedApproval to the platform SDK", async () => {
    const opened: Array<unknown> = [];
    const requested: Array<unknown> = [];
    const approvalId = asApprovalId("app_2");

    const platform: SharedDevicePlatform = {
      session: {
        openTile: async (tile) => {
          opened.push(tile);
        },
        signOut: async () => undefined,
      },
      core: {
        devices: {
          approvals: {
            request: async (args) => {
              requested.push(args);

              return { approvalId, expiresAt: 5000 };
            },
          },
        },
      },
    };

    await openSharedTile(platform, "dv_1.secret", kidId);
    await openSharedTile(platform, "dv_1.secret", aikoId, {
      kind: "code",
      by: aikoId,
      code: "1234",
    });

    const result = await requestSharedApproval(platform, "dv_1.secret", {
      intent: "open",
      userId: aikoId,
    });

    expect(opened).toEqual([
      { device: "dv_1.secret", userId: kidId },
      {
        device: "dv_1.secret",
        userId: aikoId,
        proof: { kind: "code", by: aikoId, code: "1234" },
      },
    ]);

    expect(requested).toEqual([{ device: "dv_1.secret", ask: { intent: "open", userId: aikoId } }]);

    expect(result).toEqual({ approvalId, expiresAt: 5000 });
  });
});

describe("deriveTvSessionPhase", () => {
  const base = {
    connection: SERVER,
    joining: false,
    unreachable: false,
    authStatus: "signedOut" as const,
    signingIn: false,
    deviceCode: null,
    picker: null,
    activeUser: null,
  };

  it("prioritizes joining, disconnected, unreachable, and loading states", () => {
    expect(deriveTvSessionPhase({ ...base, joining: true })).toEqual({ kind: "joining" });
    expect(deriveTvSessionPhase({ ...base, connection: null })).toEqual({ kind: "disconnected" });
    expect(deriveTvSessionPhase({ ...base, unreachable: true })).toEqual({
      kind: "unreachable",
      server: SERVER,
    });
    expect(deriveTvSessionPhase({ ...base, authStatus: "loading" })).toEqual({
      kind: "loading",
      server: SERVER,
    });
    expect(deriveTvSessionPhase({ ...base, signingIn: true })).toEqual({
      kind: "loading",
      server: SERVER,
    });
  });

  it("shows the shared picker when signed out on an enrolled shared device", () => {
    const picker = sharedPicker();

    expect(
      deriveTvSessionPhase({
        ...base,
        deviceCode: "dv_tv.secret",
        picker,
      }),
    ).toEqual({
      kind: "picker",
      server: SERVER,
      deviceCode: "dv_tv.secret",
      picker,
    });
  });

  it("falls back to signedOut on a personal device or before enrollment", () => {
    expect(deriveTvSessionPhase(base)).toEqual({ kind: "signedOut", server: SERVER });

    expect(
      deriveTvSessionPhase({
        ...base,
        deviceCode: "dv_personal.secret",
        picker: {
          deviceId: asDeviceId("d_p"),
          name: "Personal TV",
          mode: "personal",
          tiles: [],
        },
      }),
    ).toEqual({ kind: "signedOut", server: SERVER });
  });

  it("waits in loading until activeUser resolves, then transitions to ready", () => {
    expect(
      deriveTvSessionPhase({
        ...base,
        authStatus: "signedIn",
        activeUser: null,
      }),
    ).toEqual({ kind: "loading", server: SERVER });

    expect(
      deriveTvSessionPhase({
        ...base,
        authStatus: "signedIn",
        picker: sharedPicker(),
        activeUser: { userId: aikoId, username: "aiko" },
      }),
    ).toEqual({
      kind: "ready",
      server: SERVER,
      mode: "shared",
      user: { userId: aikoId, username: "aiko" },
    });
  });
});
