import { Brand } from "effect";
import { describe, expect, it } from "vitest";

import { initialJoinServerUrl, persistConnect, persistDisconnect } from "./connection";
import { memoryKeychain } from "./keychain";
import type { Keychains } from "./keychains";
import {
  readConnection,
  readManuallyDisconnected,
  readSharedServer,
  sessionKeyFor,
  writePhoneAccount,
  writeSharedServer,
} from "./records";
import type { UserId } from "./records";
import type { ServerConnection } from "./server";
import {
  deriveTvSessionPhase,
  isKidHoldingDevice,
  openSharedTile,
  requestSharedApproval,
  resolvePendingApproval,
  tileUnlockOptions,
} from "./shared-device";
import type {
  PendingTileApproval,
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

const OTHER_SERVER: ServerConnection = {
  mediaUrl: "http://other.test",
  convexUrl: "http://other.test/convex",
  moviesUrl: "http://other.test/movies",
};

const aikoId = asUserId("u_aiko");

const mateoId = asUserId("u_mateo");

const kidId = asUserId("u_kid");

const secondKidId = asUserId("u_kid_2");

const openTile: SharedPickerTile = {
  userId: kidId,
  username: "kids",
  kid: true,
  code: "none",
  lock: { state: "open" },
};

const kidLockedByKidHoldTile: SharedPickerTile = {
  userId: secondKidId,
  username: "kids-2",
  kid: true,
  code: "ready",
  lock: { state: "locked", because: ["kid-holds-device"], opensWith: "adult" },
};

const adultReadyTile: SharedPickerTile = {
  userId: aikoId,
  username: "aiko",
  kid: false,
  code: "ready",
  lock: { state: "locked", because: ["kid-listed"], opensWith: "self" },
};

const adultOffTile: SharedPickerTile = {
  userId: mateoId,
  username: "mateo",
  kid: false,
  code: "off",
  lock: { state: "locked", because: ["admin-rule"], opensWith: "self-or-adult" },
};

const sharedPicker = (overrides: Partial<SharedPickerView> = {}): SharedPickerView => ({
  deviceId: asDeviceId("d_tv"),
  name: "Living Room Apple TV",
  mode: "shared",
  holder: null,
  tiles: [adultReadyTile, openTile],
  approval: null,
  ...overrides,
});

const memoryStore = (sharesWithApps: boolean): Keychains => {
  const own = memoryKeychain();
  const shared = sharesWithApps ? memoryKeychain() : own;

  return {
    own,
    shared,
    sharesWithApps,
    sessions: {
      getItem: async () => null,
      setItem: async () => undefined,
      removeItem: async () => undefined,
    },
  };
};

describe("shared server record and connection persistence", () => {
  it("stores, reads, and clears the shared server address", () => {
    const shared = memoryKeychain();

    expect(readSharedServer(shared)).toBeNull();
    writeSharedServer(shared, "http://cinema.test");
    expect(readSharedServer(shared)).toBe("http://cinema.test");
    writeSharedServer(shared, null);
    expect(readSharedServer(shared)).toBeNull();
  });

  it("prevents self-rejoin after explicit disconnect on a no-team store and preserves sibling records on shared stores", () => {
    const noTeam = memoryStore(false);

    persistConnect(noTeam, null, SERVER);
    expect(readConnection(noTeam.own)).toEqual(SERVER);
    expect(readSharedServer(noTeam.shared)).toBe(SERVER.mediaUrl);

    persistDisconnect(noTeam, SERVER);
    expect(readConnection(noTeam.own)).toBeNull();
    expect(readManuallyDisconnected(noTeam.own)).toBe(true);
    expect(readSharedServer(noTeam.shared)).toBeNull();
    expect(initialJoinServerUrl(noTeam)).toBeNull();

    const sharedTeam = memoryStore(true);

    persistConnect(sharedTeam, null, SERVER);
    writePhoneAccount(sharedTeam.shared, {
      server: SERVER.mediaUrl,
      userId: aikoId,
      grant: "dg_1.secret",
    });
    persistDisconnect(sharedTeam, SERVER);

    expect(readSharedServer(sharedTeam.shared)).toBe(SERVER.mediaUrl);
    expect(initialJoinServerUrl(sharedTeam)).toBeNull();

    persistConnect(sharedTeam, null, OTHER_SERVER);
    expect(readManuallyDisconnected(sharedTeam.own)).toBe(false);
    expect(readConnection(sharedTeam.own)).toEqual(OTHER_SERVER);
  });

  it("clears the previous server session when switching servers", () => {
    const store = memoryStore(true);

    store.own.write(sessionKeyFor(SERVER.mediaUrl), "token-1");
    persistConnect(store, SERVER, OTHER_SERVER);

    expect(store.own.read(sessionKeyFor(SERVER.mediaUrl))).toBeNull();
    expect(readSharedServer(store.shared)).toBe(OTHER_SERVER.mediaUrl);
  });

  it("keeps the session on the server left behind for an app that resumes it", () => {
    const store = memoryStore(true);

    store.own.write(sessionKeyFor(SERVER.mediaUrl), "token-1");
    persistConnect(store, SERVER, OTHER_SERVER, true);

    expect(store.own.read(sessionKeyFor(SERVER.mediaUrl))).toBe("token-1");
  });
});

describe("tileUnlockOptions", () => {
  it("opens unlocked tiles without any proof", () => {
    expect(tileUnlockOptions(openTile, [adultReadyTile, openTile])).toEqual({
      open: true,
      approvalIntent: null,
      eligibleProvers: [],
      codeProvers: [],
      canUseCode: false,
      codeLockedOut: false,
      canUsePassword: false,
      canRequestApproval: false,
      opensWith: "none",
    });
  });

  it("uses self prover and open intent for self-locked tiles", () => {
    const options = tileUnlockOptions(adultReadyTile, [adultReadyTile, adultOffTile, openTile]);

    expect(options).toEqual({
      open: false,
      approvalIntent: "open",
      eligibleProvers: [adultReadyTile],
      codeProvers: [adultReadyTile],
      canUseCode: true,
      codeLockedOut: false,
      canUsePassword: true,
      canRequestApproval: true,
      opensWith: "self",
    });
  });

  it("derives adult provers and leave intent when opensWith is adult", () => {
    const onlyOffAdult = tileUnlockOptions(kidLockedByKidHoldTile, [
      adultOffTile,
      openTile,
      kidLockedByKidHoldTile,
    ]);

    expect(onlyOffAdult).toEqual({
      open: false,
      approvalIntent: "leave",
      eligibleProvers: [adultOffTile],
      codeProvers: [],
      canUseCode: false,
      codeLockedOut: true,
      canUsePassword: true,
      canRequestApproval: true,
      opensWith: "adult",
    });

    const withReadyAdult = tileUnlockOptions(kidLockedByKidHoldTile, [
      adultReadyTile,
      adultOffTile,
      openTile,
      kidLockedByKidHoldTile,
    ]);

    expect(withReadyAdult.approvalIntent).toBe("leave");
    expect(withReadyAdult.eligibleProvers).toEqual([adultReadyTile, adultOffTile]);
    expect(withReadyAdult.codeProvers).toEqual([adultReadyTile]);
    expect(withReadyAdult.canUseCode).toBe(true);
    expect(withReadyAdult.codeLockedOut).toBe(false);
  });

  it("includes both self and adult provers for self-or-adult locks", () => {
    const lockedOutSelfOnly = tileUnlockOptions(adultOffTile, [adultOffTile, openTile]);

    expect(lockedOutSelfOnly.canUseCode).toBe(false);
    expect(lockedOutSelfOnly.codeLockedOut).toBe(true);
    expect(lockedOutSelfOnly.approvalIntent).toBe("open");

    const withReadyAdult = tileUnlockOptions(adultOffTile, [
      adultOffTile,
      adultReadyTile,
      openTile,
    ]);

    expect(withReadyAdult.canUseCode).toBe(true);
    expect(withReadyAdult.codeProvers).toEqual([adultReadyTile]);
    expect(withReadyAdult.codeLockedOut).toBe(false);
  });
});

describe("resolvePendingApproval and shared device helpers", () => {
  it("detects when a kid currently holds the shared device", () => {
    expect(isKidHoldingDevice(sharedPicker({ holder: null }))).toBe(false);
    expect(isKidHoldingDevice(sharedPicker({ holder: aikoId }))).toBe(false);
    expect(isKidHoldingDevice(sharedPicker({ holder: kidId }))).toBe(true);
  });

  it("redeems only matching unexpired open approvals in approved or redeemed states", () => {
    const id = asApprovalId("app_1");
    const otherId = asApprovalId("app_other");

    const waiting: PendingTileApproval = {
      deviceCode: "dv_tv.secret",
      approvalId: id,
      intent: "open",
      targetUserId: aikoId,
      expiresAt: 5000,
      listed: false,
    };

    expect(
      resolvePendingApproval(
        sharedPicker({
          approval: {
            approvalId: id,
            intent: "open",
            userId: aikoId,
            state: "approved",
            expiresAt: 5000,
          },
        }),
        "dv_other.secret",
        waiting,
        1000,
      ),
    ).toEqual({ kind: "wait" });

    expect(
      resolvePendingApproval(
        sharedPicker({
          approval: {
            approvalId: otherId,
            intent: "open",
            userId: aikoId,
            state: "approved",
            expiresAt: 5000,
          },
        }),
        "dv_tv.secret",
        waiting,
        1000,
      ),
    ).toEqual({ kind: "wait" });

    expect(
      resolvePendingApproval(
        sharedPicker({
          approval: {
            approvalId: id,
            intent: "open",
            userId: aikoId,
            state: "approved",
            expiresAt: 5000,
          },
        }),
        "dv_tv.secret",
        waiting,
        1000,
      ),
    ).toEqual({ kind: "redeem-open", approvalId: id, userId: aikoId });

    expect(
      resolvePendingApproval(
        sharedPicker({
          approval: {
            approvalId: id,
            intent: "open",
            userId: aikoId,
            state: "redeemed",
            expiresAt: 5000,
          },
        }),
        "dv_tv.secret",
        waiting,
        1000,
      ),
    ).toEqual({ kind: "redeem-open", approvalId: id, userId: aikoId });

    expect(
      resolvePendingApproval(
        sharedPicker({
          approval: {
            approvalId: id,
            intent: "open",
            userId: aikoId,
            state: "approved",
            expiresAt: 5000,
          },
        }),
        "dv_tv.secret",
        waiting,
        5000,
      ),
    ).toEqual({ kind: "expired" });

    expect(
      resolvePendingApproval(
        sharedPicker({
          approval: {
            approvalId: id,
            intent: "open",
            userId: aikoId,
            state: "denied",
            expiresAt: 5000,
          },
        }),
        "dv_tv.secret",
        waiting,
        1000,
      ),
    ).toEqual({ kind: "denied" });
  });

  it("never submits a leave approval as an open proof and signals leave-released once cleared", () => {
    const id = asApprovalId("app_leave");

    const waitingLeave: PendingTileApproval = {
      deviceCode: "dv_tv.secret",
      approvalId: id,
      intent: "leave",
      targetUserId: secondKidId,
      expiresAt: 5000,
      listed: false,
    };

    expect(
      resolvePendingApproval(
        sharedPicker({
          holder: kidId,
          tiles: [openTile, kidLockedByKidHoldTile],
          approval: {
            approvalId: id,
            intent: "leave",
            userId: kidId,
            state: "approved",
            expiresAt: 5000,
          },
        }),
        "dv_tv.secret",
        waitingLeave,
        1000,
      ),
    ).toEqual({ kind: "leave-released", userId: secondKidId });

    expect(
      resolvePendingApproval(
        sharedPicker({ tiles: [openTile, kidLockedByKidHoldTile] }),
        "dv_tv.secret",
        waitingLeave,
        1000,
      ),
    ).toEqual({ kind: "leave-released", userId: secondKidId });
  });

  it("ends the wait when the picker drops an approval it had listed", () => {
    const waiting: PendingTileApproval = {
      deviceCode: "dv_tv.secret",
      approvalId: asApprovalId("app_dropped"),
      intent: "open",
      targetUserId: aikoId,
      expiresAt: 5000,
      listed: false,
    };

    const picker = sharedPicker({ approval: null });

    expect(resolvePendingApproval(picker, "dv_tv.secret", waiting, 1000)).toEqual({
      kind: "wait",
    });
    expect(
      resolvePendingApproval(picker, "dv_tv.secret", { ...waiting, listed: true }, 1000),
    ).toEqual({ kind: "expired" });
  });

  it("ends the wait when the person asked for leaves the picker", () => {
    const waiting: PendingTileApproval = {
      deviceCode: "dv_tv.secret",
      approvalId: asApprovalId("app_gone"),
      intent: "open",
      targetUserId: aikoId,
      expiresAt: 5000,
      listed: false,
    };

    expect(
      resolvePendingApproval(sharedPicker({ tiles: [openTile] }), "dv_tv.secret", waiting, 1000),
    ).toEqual({ kind: "gone" });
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
    pickerStatus: "idle" as const,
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

  it("holds in loading while an enrolled device picker is loading and reports unreachable on picker error", () => {
    expect(
      deriveTvSessionPhase({
        ...base,
        deviceCode: "dv_tv.secret",
        pickerStatus: "loading",
      }),
    ).toEqual({ kind: "loading", server: SERVER });

    expect(
      deriveTvSessionPhase({
        ...base,
        authStatus: "signedIn",
        activeUser: { userId: aikoId, username: "aiko" },
        deviceCode: "dv_tv.secret",
        pickerStatus: "loading",
      }),
    ).toEqual({ kind: "loading", server: SERVER });

    expect(
      deriveTvSessionPhase({
        ...base,
        deviceCode: "dv_tv.secret",
        pickerStatus: "error",
      }),
    ).toEqual({ kind: "unreachable", server: SERVER });

    expect(
      deriveTvSessionPhase({
        ...base,
        deviceCode: "dv_removed.secret",
        pickerStatus: "notFound",
      }),
    ).toEqual({ kind: "signedOut", server: SERVER });

    expect(
      deriveTvSessionPhase({
        ...base,
        authStatus: "signedIn",
        activeUser: { userId: aikoId, username: "aiko" },
        deviceCode: "dv_removed.secret",
        pickerStatus: "notFound",
      }),
    ).toEqual({ kind: "signedOut", server: SERVER });

    expect(
      deriveTvSessionPhase({
        ...base,
        authStatus: "signedIn",
        activeUser: { userId: aikoId, username: "aiko" },
        deviceCode: "dv_tv.secret",
        pickerStatus: "error",
      }),
    ).toEqual({
      kind: "ready",
      server: SERVER,
      mode: "unknown",
      user: { userId: aikoId, username: "aiko" },
    });
  });

  it("shows the shared picker when signed out on an enrolled shared device", () => {
    const picker = sharedPicker();

    expect(
      deriveTvSessionPhase({
        ...base,
        deviceCode: "dv_tv.secret",
        pickerStatus: "ready",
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
        pickerStatus: "ready",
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
        deviceCode: "dv_tv.secret",
        pickerStatus: "ready",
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
