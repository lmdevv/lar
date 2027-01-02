import { Buffer } from "node:buffer";

import { describe, expect, it } from "vitest";

import { LOCAL_LINK_MAX_BYTES } from "./local-links";
import type {
  ListeningLocalLink,
  LocalLinkHandle,
  LocalLinkHandlers,
  LocalLinks,
} from "./local-links";
import type { ConnectResult, ServerConnection } from "./server";
import {
  createPhoneTvSetupController,
  createTvSetupController,
  PHONE_SETUP_CODE_TIMEOUT_MS,
  PHONE_SETUP_CONNECT_FAILED,
  PHONE_SETUP_HELLO_TIMEOUT_MS,
  TV_SETUP_RENEW_MS,
  TV_SETUP_RETRY_MS,
  TV_SETUP_SIGN_IN_TIMEOUT_MS,
} from "./tv-setup";
import type { ScheduleFn } from "./tv-setup";
import { parseTvSetupLink } from "./tv-setup-link";
import type { TvSetupLink } from "./tv-setup-link";

const SERVER: ServerConnection = {
  mediaUrl: "https://cinema.home",
  convexUrl: "https://cinema.home/convex",
  moviesUrl: "https://cinema.home/movies",
};

const flushMicrotasks = (): Promise<void> =>
  Promise.resolve()
    .then(() => undefined)
    .then(() => undefined)
    .then(() => undefined)
    .then(() => undefined);

interface DeferredBox<A> {
  resolve: ((value: A) => void) | null;
}

const createDeferredBox = <A>(): DeferredBox<A> => ({ resolve: null });

interface TestScheduler {
  readonly schedule: ScheduleFn;
  readonly advance: (ms: number) => void;
  readonly pendingCount: () => number;
}

const createTestScheduler = (): TestScheduler => {
  let now = 0;
  let nextId = 0;

  const timers = new Map<number, { readonly at: number; readonly run: () => void }>();

  const schedule: ScheduleFn = (ms, run) => {
    const id = (nextId += 1);

    timers.set(id, { at: now + ms, run });

    return () => {
      timers.delete(id);
    };
  };

  const nextDueTimer = (target: number): number | null => {
    let earliestId: number | null = null;
    let earliestAt = target + 1;

    for (const [id, entry] of timers) {
      if (entry.at <= target && entry.at < earliestAt) {
        earliestAt = entry.at;
        earliestId = id;
      }
    }

    return earliestId;
  };

  const advance = (ms: number): void => {
    const target = now + ms;
    let earliestId = nextDueTimer(target);

    while (earliestId !== null) {
      const entry = timers.get(earliestId);

      timers.delete(earliestId);

      if (entry !== undefined) {
        now = entry.at;
        entry.run();
      }

      earliestId = nextDueTimer(target);
    }

    now = target;
  };

  return { schedule, advance, pendingCount: () => timers.size };
};

interface PeerConnection {
  readonly tvHandlers: LocalLinkHandlers;
  readonly phoneHandlers: LocalLinkHandlers;
  tvClosed: boolean;
  phoneClosed: boolean;
}

interface ListenerRecord {
  readonly key: string;
  readonly hosts: ReadonlyArray<string>;
  readonly port: number;
  readonly handlers: LocalLinkHandlers;
  open: boolean;
  accepted: boolean;
  peer: PeerConnection | null;
}

interface MemoryNetworkOptions {
  readonly hosts?: ReadonlyArray<string>;
  readonly failNextListen?: boolean;
  readonly deferConnect?: boolean;
}

interface MemoryNetwork {
  readonly links: LocalLinks;
  readonly sentToTv: Array<string>;
  readonly sentToPhone: Array<string>;
  setHosts: (hosts: ReadonlyArray<string>) => void;
  setFailListen: (fail: boolean) => void;
  failActiveListener: () => void;
  injectToTv: (raw: string) => void;
  injectToPhone: (raw: string) => void;
  flushPendingConnects: () => void;
}

const createMemoryNetwork = (initial: MemoryNetworkOptions = {}): MemoryNetwork => {
  let hosts: ReadonlyArray<string> = initial.hosts ?? ["192.168.1.25"];
  let failListen = initial.failNextListen ?? false;
  const deferConnect = initial.deferConnect ?? false;
  let keyCounter = 0;
  let portCounter = 51000;
  const listeners = new Map<number, ListenerRecord>();
  const sentToTv: Array<string> = [];
  const sentToPhone: Array<string> = [];
  let activePeer: PeerConnection | null = null;
  let pendingConnects: Array<() => void> = [];

  const closePeer = (peer: PeerConnection): void => {
    if (activePeer === peer) activePeer = null;

    if (!peer.tvClosed) {
      peer.tvClosed = true;
      peer.tvHandlers.onClose();
    }

    if (!peer.phoneClosed) {
      peer.phoneClosed = true;
      peer.phoneHandlers.onClose();
    }
  };

  const links: LocalLinks = {
    randomKey: () => {
      keyCounter += 1;
      const bytes = Buffer.alloc(32, keyCounter % 251);

      bytes[0] = keyCounter & 0xff;
      bytes[1] = (keyCounter >> 8) & 0xff;

      return bytes.toString("base64url");
    },

    listen: async (key, handlers): Promise<ListeningLocalLink> => {
      if (failListen || hosts.length === 0) {
        throw new Error("Unable to listen");
      }

      const port = (portCounter += 1);

      const record: ListenerRecord = {
        key,
        hosts: [...hosts],
        port,
        handlers,
        open: true,
        accepted: false,
        peer: null,
      };

      listeners.set(port, record);

      return {
        hosts: record.hosts,
        port,
        send: (text) => {
          const peer = record.peer;

          if (peer === null || peer.tvClosed || peer.phoneClosed) return;

          if (Buffer.byteLength(text, "utf8") > LOCAL_LINK_MAX_BYTES) {
            closePeer(peer);

            return;
          }

          sentToPhone.push(text);
          peer.phoneHandlers.onMessage(text);
        },
        close: () => {
          listeners.delete(port);

          if (record.peer !== null) {
            closePeer(record.peer);

            return;
          }

          if (record.open) {
            record.open = false;
            record.handlers.onClose();
          }
        },
      };
    },

    connect: (key, dialHosts, port, handlers): LocalLinkHandle => {
      let peer: PeerConnection | null = null;
      let closed = false;

      const finishClosed = (): void => {
        if (closed) return;

        closed = true;

        if (peer !== null) {
          closePeer(peer);
        } else {
          handlers.onClose();
        }
      };

      const runConnect = (): void => {
        if (closed) return;

        const listener = listeners.get(port);

        if (
          listener === undefined ||
          !listener.open ||
          listener.accepted ||
          listener.key !== key ||
          !dialHosts.some((host) => listener.hosts.includes(host))
        ) {
          finishClosed();

          return;
        }

        // One-use listener stops accepting once the first TLS handshake finishes.
        listener.accepted = true;
        listeners.delete(port);

        peer = {
          tvHandlers: listener.handlers,
          phoneHandlers: handlers,
          tvClosed: false,
          phoneClosed: false,
        };
        listener.peer = peer;
        activePeer = peer;

        handlers.onOpen();
        listener.handlers.onOpen();
      };

      if (deferConnect) {
        pendingConnects.push(runConnect);
      } else {
        queueMicrotask(runConnect);
      }

      return {
        send: (text) => {
          if (closed || peer === null || peer.tvClosed || peer.phoneClosed) return;

          if (Buffer.byteLength(text, "utf8") > LOCAL_LINK_MAX_BYTES) {
            closePeer(peer);

            return;
          }

          sentToTv.push(text);
          peer.tvHandlers.onMessage(text);
        },
        close: finishClosed,
      };
    },
  };

  return {
    links,
    sentToTv,
    sentToPhone,
    setHosts: (next) => {
      hosts = next;
    },
    setFailListen: (fail) => {
      failListen = fail;
    },
    failActiveListener: () => {
      for (const [port, listener] of listeners) {
        listeners.delete(port);

        if (listener.open) {
          listener.open = false;
          listener.handlers.onClose();
        }
      }
    },
    injectToTv: (raw) => {
      activePeer?.tvHandlers.onMessage(raw);
    },
    injectToPhone: (raw) => {
      activePeer?.phoneHandlers.onMessage(raw);
    },
    flushPendingConnects: () => {
      const queued = pendingConnects;

      pendingConnects = [];

      for (const run of queued) {
        run();
      }
    },
  };
};

const requireLink = (code: string): TvSetupLink => {
  const parsed = parseTvSetupLink(code);

  if (parsed === null) throw new Error(`Expected valid TV setup link, got: ${code}`);

  return parsed;
};

/** A TV and a phone whose person tapped Set up, with the TV already on the phone's server. */
const confirmed = async (approve: () => Promise<void>) => {
  const net = createMemoryNetwork();
  const clock = createTestScheduler();

  const tv = createTvSetupController({
    links: net.links,
    scheme: "movies",
    tvName: "Apple TV",
    hasServer: false,
    active: true,
    onConnect: () => {
      tv.setConditions({ hasServer: true, active: true });
    },
    probe: async () => ({ ok: true, connection: SERVER }),
    schedule: clock.schedule,
  });

  await flushMicrotasks();
  const waiting = tv.getState();

  if (waiting.kind !== "waiting") throw new Error("expected waiting");

  const phone = createPhoneTvSetupController({
    links: net.links,
    link: requireLink(waiting.code),
    server: SERVER,
    approve,
    schedule: clock.schedule,
  });

  await flushMicrotasks();
  phone.confirm();
  await flushMicrotasks();
  expect(tv.getState()).toEqual({ kind: "signingIn" });

  return { tv, phone, clock };
};

/** A TV in `signingIn` with a peer that sends only what the test sends, unlike the iPhone app. */
const signingInWithRawPeer = async () => {
  const net = createMemoryNetwork();
  const clock = createTestScheduler();

  const tv = createTvSetupController({
    links: net.links,
    scheme: "movies",
    tvName: "Apple TV",
    hasServer: false,
    active: true,
    onConnect: () => {
      tv.setConditions({ hasServer: true, active: true });
    },
    probe: async () => ({ ok: true, connection: SERVER }),
    schedule: clock.schedule,
  });

  await flushMicrotasks();
  const waiting = tv.getState();

  if (waiting.kind !== "waiting") throw new Error("expected waiting");

  const link = requireLink(waiting.code);

  const peer = net.links.connect(link.key, link.hosts, link.port, {
    onOpen: () => undefined,
    onMessage: () => undefined,
    onClose: () => undefined,
  });

  await flushMicrotasks();
  peer.send(JSON.stringify({ kind: "server", ...SERVER }));
  await flushMicrotasks();
  expect(tv.getState()).toEqual({ kind: "signingIn" });

  return { tv, peer, clock };
};

describe("TV setup state machines over in-memory LocalLinks", () => {
  it("completes the full flow end to end over the in-memory pair", async () => {
    const net = createMemoryNetwork();
    const clock = createTestScheduler();
    const connected: Array<ServerConnection> = [];
    const approvedCodes: Array<string> = [];

    const tv = createTvSetupController({
      links: net.links,
      scheme: "movies",
      tvName: "Living Room Apple TV (Movies)",
      hasServer: false,
      active: true,
      onConnect: (connection) => {
        connected.push(connection);
        tv.setConditions({ hasServer: true, active: true });
      },
      probe: async (mediaUrl, convexUrl) => ({
        ok: true,
        connection: { mediaUrl, convexUrl, moviesUrl: `${mediaUrl}/movies` },
      }),
      schedule: clock.schedule,
    });

    await flushMicrotasks();
    const waiting = tv.getState();

    expect(waiting.kind).toBe("waiting");

    if (waiting.kind !== "waiting") return;

    const link = requireLink(waiting.code);

    const phone = createPhoneTvSetupController({
      links: net.links,
      link,
      server: SERVER,
      approve: async (userCode) => {
        approvedCodes.push(userCode);
      },
      schedule: clock.schedule,
    });

    await flushMicrotasks();
    expect(tv.getState()).toEqual({ kind: "joined" });
    expect(phone.getState()).toEqual({
      kind: "asking",
      tvName: "Living Room Apple TV (Movies)",
    });

    phone.confirm();
    await flushMicrotasks();

    expect(connected).toEqual([SERVER]);
    expect(tv.getState()).toEqual({ kind: "signingIn" });
    expect(phone.getState()).toEqual({
      kind: "sending",
      tvName: "Living Room Apple TV (Movies)",
    });

    tv.sendUserCode("hd5r5gtl");
    await flushMicrotasks();

    expect(approvedCodes).toEqual(["HD5R-5GTL"]);
    expect(phone.getState()).toEqual({
      kind: "done",
      signedIn: true,
      tvName: "Living Room Apple TV (Movies)",
    });
    // TV stays in `approved` even after the phone closes the link so sign-in never flashes QR.
    expect(tv.getState()).toEqual({ kind: "approved" });

    tv.end();
    expect(tv.getState()).toEqual({ kind: "off" });

    phone.dispose();
    tv.dispose();
  });

  it("never sends server details or approves anything before the user taps Set up", async () => {
    const net = createMemoryNetwork();
    const approvedCodes: Array<string> = [];
    const connected: Array<ServerConnection> = [];

    const tv = createTvSetupController({
      links: net.links,
      scheme: "music",
      tvName: "Bedroom TV (Music)",
      hasServer: false,
      active: true,
      onConnect: (conn) => connected.push(conn),
      probe: async () => ({ ok: true, connection: SERVER }),
    });

    await flushMicrotasks();
    const waiting = tv.getState();

    if (waiting.kind !== "waiting") throw new Error("expected waiting");

    const phone = createPhoneTvSetupController({
      links: net.links,
      link: requireLink(waiting.code),
      server: SERVER,
      approve: async (code) => {
        approvedCodes.push(code);
      },
    });

    await flushMicrotasks();
    expect(phone.getState()).toEqual({ kind: "asking", tvName: "Bedroom TV (Music)" });
    expect(net.sentToTv).toEqual([]);
    expect(connected).toEqual([]);
    expect(approvedCodes).toEqual([]);

    // Even if a malicious peer sends a sign-in code before the tap, the phone refuses and closes.
    net.injectToPhone(JSON.stringify({ kind: "code", userCode: "HD5R-5GTL" }));
    await flushMicrotasks();

    expect(approvedCodes).toEqual([]);
    expect(net.sentToTv).toEqual([]);
    expect(phone.getState().kind).toBe("failed");

    phone.dispose();
    tv.dispose();
  });

  it("tells the phone when the server is unreachable and rotates to a new TV code", async () => {
    const net = createMemoryNetwork();

    const tv = createTvSetupController({
      links: net.links,
      scheme: "movies",
      tvName: "Apple TV (Movies)",
      hasServer: false,
      active: true,
      onConnect: () => {
        throw new Error("should not connect");
      },
      probe: async () => ({ ok: false, failure: "unreachable" }),
    });

    await flushMicrotasks();
    const first = tv.getState();

    if (first.kind !== "waiting") throw new Error("expected waiting");

    const phone = createPhoneTvSetupController({
      links: net.links,
      link: requireLink(first.code),
      server: SERVER,
      approve: async () => undefined,
    });

    await flushMicrotasks();
    phone.confirm();
    await flushMicrotasks();

    expect(phone.getState()).toEqual({
      kind: "failed",
      message: "Your Apple TV can't reach cinema.home.",
      canRetry: false,
    });

    const second = tv.getState();

    expect(second.kind).toBe("waiting");

    if (second.kind === "waiting") {
      expect(second.code).not.toBe(first.code);
    }

    phone.dispose();
    tv.dispose();
  });

  it("handles the phone leaving in connecting, asking, checking, and signingIn states", async () => {
    const net = createMemoryNetwork({ deferConnect: true });
    const connected: Array<ServerConnection> = [];
    const probeBox = createDeferredBox<ConnectResult>();

    const tv = createTvSetupController({
      links: net.links,
      scheme: "movies",
      tvName: "Apple TV (Movies)",
      hasServer: false,
      active: true,
      onConnect: (conn) => {
        connected.push(conn);
        tv.setConditions({ hasServer: true, active: true });
      },
      probe: () =>
        new Promise<ConnectResult>((resolve) => {
          probeBox.resolve = resolve;
        }),
    });

    await flushMicrotasks();
    const code1 = tv.getState();

    if (code1.kind !== "waiting") throw new Error("expected waiting");

    // 1. Phone leaves while connecting (before handshake): TV stays waiting on same code.
    const phone1 = createPhoneTvSetupController({
      links: net.links,
      link: requireLink(code1.code),
      server: SERVER,
      approve: async () => undefined,
    });

    phone1.dispose();
    net.flushPendingConnects();
    await flushMicrotasks();
    expect(tv.getState()).toEqual(code1);

    // 2. Phone leaves in `asking`: TV rotates to a brand-new code.
    const phone2 = createPhoneTvSetupController({
      links: net.links,
      link: requireLink(code1.code),
      server: SERVER,
      approve: async () => undefined,
    });

    net.flushPendingConnects();
    await flushMicrotasks();
    expect(tv.getState()).toEqual({ kind: "joined" });
    expect(phone2.getState().kind).toBe("asking");

    phone2.cancel();
    phone2.dispose();
    await flushMicrotasks();

    const code2 = tv.getState();

    expect(code2.kind).toBe("waiting");

    if (code2.kind !== "waiting") throw new Error("expected rotated code");
    expect(code2.code).not.toBe(code1.code);

    // 3. Phone leaves while TV is `checking`: TV drops late probe and rotates to a new code.
    const phone3 = createPhoneTvSetupController({
      links: net.links,
      link: requireLink(code2.code),
      server: SERVER,
      approve: async () => undefined,
    });

    net.flushPendingConnects();
    await flushMicrotasks();
    phone3.confirm();
    await flushMicrotasks();
    expect(tv.getState()).toEqual({ kind: "checking" });

    phone3.dispose();
    await flushMicrotasks();

    const code3 = tv.getState();

    expect(code3.kind).toBe("waiting");

    if (code3.kind !== "waiting") throw new Error("expected rotated code after checking close");
    expect(code3.code).not.toBe(code2.code);

    // Late probe answer from attempt 3 must be dropped and never call onConnect.
    probeBox.resolve?.({ ok: true, connection: SERVER });
    await flushMicrotasks();
    expect(connected).toEqual([]);

    // 4. Phone leaves while TV is `signingIn`: TV ends setup (`off`) for ordinary sign-in screen.
    const phone4 = createPhoneTvSetupController({
      links: net.links,
      link: requireLink(code3.code),
      server: SERVER,
      approve: async () => undefined,
    });

    net.flushPendingConnects();
    await flushMicrotasks();
    phone4.confirm();
    await flushMicrotasks();

    probeBox.resolve?.({ ok: true, connection: SERVER });
    await flushMicrotasks();
    expect(tv.getState()).toEqual({ kind: "signingIn" });

    phone4.dispose();
    await flushMicrotasks();
    expect(tv.getState()).toEqual({ kind: "off" });

    tv.dispose();
  });

  it("handles the TV closing in waiting, joined, checking, and signingIn states", async () => {
    const net = createMemoryNetwork();
    const clock = createTestScheduler();
    const probeBox = createDeferredBox<ConnectResult>();

    const tv = createTvSetupController({
      links: net.links,
      scheme: "movies",
      tvName: "Apple TV (Movies)",
      hasServer: false,
      active: true,
      onConnect: () => {
        tv.setConditions({ hasServer: true, active: true });
      },
      probe: () =>
        new Promise<ConnectResult>((resolve) => {
          probeBox.resolve = resolve;
        }),
      schedule: clock.schedule,
    });

    await flushMicrotasks();
    const initial = tv.getState();

    if (initial.kind !== "waiting") throw new Error("expected waiting");

    // 1. TV goes to background in `waiting`: closes listener; phone dialing fails with canRetry=true.
    tv.setConditions({ hasServer: false, active: false });
    expect(tv.getState()).toEqual({ kind: "off" });

    const phoneBeforeOpen = createPhoneTvSetupController({
      links: net.links,
      link: requireLink(initial.code),
      server: SERVER,
      approve: async () => undefined,
      schedule: clock.schedule,
    });

    await flushMicrotasks();
    expect(phoneBeforeOpen.getState()).toEqual({
      kind: "failed",
      message: PHONE_SETUP_CONNECT_FAILED,
      canRetry: true,
    });
    phoneBeforeOpen.dispose();

    // Returning to foreground starts listening with a new code.
    tv.setConditions({ hasServer: false, active: true });
    await flushMicrotasks();
    const resumed = tv.getState();

    if (resumed.kind !== "waiting") throw new Error("expected waiting after foreground");

    // 2. TV closes in `joined` (e.g. backgrounded): phone fails with canRetry=false.
    const phoneInJoined = createPhoneTvSetupController({
      links: net.links,
      link: requireLink(resumed.code),
      server: SERVER,
      approve: async () => undefined,
      schedule: clock.schedule,
    });

    await flushMicrotasks();
    expect(phoneInJoined.getState().kind).toBe("asking");

    tv.setConditions({ hasServer: false, active: false });
    await flushMicrotasks();
    expect(tv.getState()).toEqual({ kind: "off" });
    expect(phoneInJoined.getState()).toMatchObject({ kind: "failed", canRetry: false });
    phoneInJoined.dispose();

    // 3. TV closes in `checking`: phone fails with canRetry=false.
    tv.setConditions({ hasServer: false, active: true });
    await flushMicrotasks();
    const waiting3 = tv.getState();

    if (waiting3.kind !== "waiting") throw new Error("expected waiting");

    const phoneInChecking = createPhoneTvSetupController({
      links: net.links,
      link: requireLink(waiting3.code),
      server: SERVER,
      approve: async () => undefined,
      schedule: clock.schedule,
    });

    await flushMicrotasks();
    phoneInChecking.confirm();
    await flushMicrotasks();
    expect(tv.getState()).toEqual({ kind: "checking" });

    tv.setConditions({ hasServer: false, active: false });
    await flushMicrotasks();
    expect(phoneInChecking.getState()).toMatchObject({ kind: "failed", canRetry: false });
    phoneInChecking.dispose();

    // 4. TV closes in `signingIn` (e.g. device code attempt failed -> `end()`): phone fails.
    tv.setConditions({ hasServer: false, active: true });
    await flushMicrotasks();
    const waiting4 = tv.getState();

    if (waiting4.kind !== "waiting") throw new Error("expected waiting");

    const phoneInSignIn = createPhoneTvSetupController({
      links: net.links,
      link: requireLink(waiting4.code),
      server: SERVER,
      approve: async () => undefined,
      schedule: clock.schedule,
    });

    await flushMicrotasks();
    phoneInSignIn.confirm();
    await flushMicrotasks();

    probeBox.resolve?.({ ok: true, connection: SERVER });
    await flushMicrotasks();
    expect(tv.getState()).toEqual({ kind: "signingIn" });

    tv.end();
    await flushMicrotasks();
    expect(tv.getState()).toEqual({ kind: "off" });
    expect(phoneInSignIn.getState()).toMatchObject({ kind: "failed", canRetry: false });

    phoneInSignIn.dispose();
    tv.dispose();
  });

  it("closes the link on a message in the wrong state or invalid JSON", async () => {
    const net = createMemoryNetwork();

    const tv = createTvSetupController({
      links: net.links,
      scheme: "movies",
      tvName: "Apple TV (Movies)",
      hasServer: false,
      active: true,
      onConnect: () => {
        tv.setConditions({ hasServer: true, active: true });
      },
      probe: async () => ({ ok: true, connection: SERVER }),
    });

    await flushMicrotasks();
    const first = tv.getState();

    if (first.kind !== "waiting") throw new Error("expected waiting");

    const phone = createPhoneTvSetupController({
      links: net.links,
      link: requireLink(first.code),
      server: SERVER,
      approve: async () => undefined,
    });

    await flushMicrotasks();
    expect(tv.getState()).toEqual({ kind: "joined" });

    // Sending `approved` while TV is in `joined` is a wrong-state message -> closes and rotates.
    net.injectToTv(JSON.stringify({ kind: "approved" }));
    await flushMicrotasks();

    expect(phone.getState()).toMatchObject({ kind: "failed", canRetry: false });

    const rotated = tv.getState();

    expect(rotated.kind).toBe("waiting");

    if (rotated.kind !== "waiting") throw new Error("expected waiting");
    expect(rotated.code).not.toBe(first.code);
    phone.dispose();

    // Sending malformed JSON while TV is in `signingIn` closes link and ends setup (`off`).
    const phone2 = createPhoneTvSetupController({
      links: net.links,
      link: requireLink(rotated.code),
      server: SERVER,
      approve: async () => undefined,
    });

    await flushMicrotasks();
    phone2.confirm();
    await flushMicrotasks();
    expect(tv.getState()).toEqual({ kind: "signingIn" });

    net.injectToTv("{not json");
    await flushMicrotasks();
    expect(tv.getState()).toEqual({ kind: "off" });
    expect(phone2.getState()).toMatchObject({ kind: "failed", canRetry: false });

    phone2.dispose();
    tv.dispose();
  });

  it("handles an approval that fails and falls back on TV", async () => {
    const net = createMemoryNetwork();

    const tv = createTvSetupController({
      links: net.links,
      scheme: "movies",
      tvName: "Apple TV (Movies)",
      hasServer: false,
      active: true,
      onConnect: () => {
        tv.setConditions({ hasServer: true, active: true });
      },
      probe: async () => ({ ok: true, connection: SERVER }),
    });

    await flushMicrotasks();
    const waiting = tv.getState();

    if (waiting.kind !== "waiting") throw new Error("expected waiting");

    const phone = createPhoneTvSetupController({
      links: net.links,
      link: requireLink(waiting.code),
      server: SERVER,
      approve: async () => {
        throw Object.assign(new Error("expired"), { _tag: "Expired" });
      },
    });

    await flushMicrotasks();
    phone.confirm();
    await flushMicrotasks();
    tv.sendUserCode("HD5R-5GTL");
    await flushMicrotasks();

    expect(phone.getState()).toEqual({
      kind: "failed",
      message: "That code has expired. Scan the new code on your TV.",
      canRetry: false,
    });
    expect(tv.getState()).toEqual({ kind: "off" });

    phone.dispose();
    tv.dispose();
  });

  it("renews waiting codes every 5 minutes and retries failed listening after 5 seconds", async () => {
    const net = createMemoryNetwork({ failNextListen: true });
    const clock = createTestScheduler();

    const tv = createTvSetupController({
      links: net.links,
      scheme: "movies",
      tvName: "Apple TV (Movies)",
      hasServer: false,
      active: true,
      onConnect: () => undefined,
      schedule: clock.schedule,
    });

    await flushMicrotasks();
    expect(tv.getState()).toEqual({ kind: "off" });

    net.setFailListen(false);
    clock.advance(TV_SETUP_RETRY_MS);
    await flushMicrotasks();

    const first = tv.getState();

    expect(first.kind).toBe("waiting");

    if (first.kind !== "waiting") throw new Error("expected waiting");

    // Advance 5 minutes -> code renews with a fresh key/port.
    clock.advance(TV_SETUP_RENEW_MS);
    await flushMicrotasks();

    const renewed = tv.getState();

    expect(renewed.kind).toBe("waiting");

    if (renewed.kind !== "waiting") throw new Error("expected renewed waiting");
    expect(renewed.code).not.toBe(first.code);

    // Old code no longer connects.
    const oldPhone = createPhoneTvSetupController({
      links: net.links,
      link: requireLink(first.code),
      server: SERVER,
      approve: async () => undefined,
      schedule: clock.schedule,
    });

    await flushMicrotasks();
    expect(oldPhone.getState()).toEqual({
      kind: "failed",
      message: PHONE_SETUP_CONNECT_FAILED,
      canRetry: true,
    });
    oldPhone.dispose();

    // Active listener failing while waiting drops to `off` and retries after 5 s.
    net.failActiveListener();
    expect(tv.getState()).toEqual({ kind: "off" });

    clock.advance(TV_SETUP_RETRY_MS);
    await flushMicrotasks();
    expect(tv.getState().kind).toBe("waiting");

    tv.dispose();
  });

  it("times out on the phone if the TV never sends a sign-in code within 30 seconds", async () => {
    const net = createMemoryNetwork();
    const clock = createTestScheduler();

    const tv = createTvSetupController({
      links: net.links,
      scheme: "movies",
      tvName: "Apple TV (Movies)",
      hasServer: false,
      active: true,
      onConnect: () => {
        tv.setConditions({ hasServer: true, active: true });
      },
      probe: async () => ({ ok: true, connection: SERVER }),
      schedule: clock.schedule,
    });

    await flushMicrotasks();
    const waiting = tv.getState();

    if (waiting.kind !== "waiting") throw new Error("expected waiting");

    const phone = createPhoneTvSetupController({
      links: net.links,
      link: requireLink(waiting.code),
      server: SERVER,
      approve: async () => undefined,
      schedule: clock.schedule,
    });

    await flushMicrotasks();
    phone.confirm();
    await flushMicrotasks();
    expect(phone.getState().kind).toBe("sending");

    clock.advance(PHONE_SETUP_CODE_TIMEOUT_MS);
    await flushMicrotasks();

    expect(phone.getState()).toMatchObject({ kind: "failed", canRetry: false });
    expect(tv.getState()).toEqual({ kind: "off" });

    phone.dispose();
    tv.dispose();
  });

  it("says the TV is ready when it signs in before the phone hears its approval", async () => {
    const approval = createDeferredBox<void>();

    const { tv, phone } = await confirmed(
      () =>
        new Promise<void>((resolve) => {
          approval.resolve = resolve;
        }),
    );

    tv.sendUserCode("HD5R-5GTL");
    await flushMicrotasks();

    // The TV's poll finds the approval first, and its sign-in screen closes the link.
    tv.end();
    await flushMicrotasks();
    expect(phone.getState().kind).toBe("sending");

    approval.resolve?.();
    await flushMicrotasks();
    expect(phone.getState()).toEqual({ kind: "done", tvName: "Apple TV", signedIn: true });

    phone.dispose();
    tv.dispose();
  });

  it("frees both screens when the approval never answers", async () => {
    const { tv, phone, clock } = await confirmed(() => new Promise<void>(() => undefined));

    tv.sendUserCode("HD5R-5GTL");
    await flushMicrotasks();
    clock.advance(PHONE_SETUP_CODE_TIMEOUT_MS);
    await flushMicrotasks();

    expect(phone.getState()).toMatchObject({ kind: "failed", canRetry: false });
    expect(tv.getState()).toEqual({ kind: "off" });

    phone.dispose();
    tv.dispose();
  });

  it("finishes without a sign-in code when the TV opens its picker", async () => {
    let approvals = 0;

    const { tv, phone } = await confirmed(async () => {
      approvals += 1;
    });

    tv.connected();
    await flushMicrotasks();

    expect(phone.getState()).toEqual({ kind: "done", tvName: "Apple TV", signedIn: false });
    expect(tv.getState()).toEqual({ kind: "off" });
    expect(approvals).toBe(0);

    phone.dispose();
    tv.dispose();
  });

  it("shows the TV's ordinary code when a phone holds the link and goes quiet", async () => {
    const { tv, clock } = await signingInWithRawPeer();

    tv.sendUserCode("HD5R-5GTL");
    clock.advance(TV_SETUP_SIGN_IN_TIMEOUT_MS);
    expect(tv.getState()).toEqual({ kind: "off" });
    tv.dispose();
  });

  it("refuses an approval for a code the TV has not sent", async () => {
    const { tv, peer } = await signingInWithRawPeer();

    peer.send(JSON.stringify({ kind: "approved" }));
    await flushMicrotasks();
    expect(tv.getState()).toEqual({ kind: "off" });
    tv.dispose();
  });

  it("stops connecting when the link opens and the TV never says its name", async () => {
    const net = createMemoryNetwork();
    const clock = createTestScheduler();
    const key = net.links.randomKey();

    const silent = await net.links.listen(key, {
      onOpen: () => undefined,
      onMessage: () => undefined,
      onClose: () => undefined,
    });

    const phone = createPhoneTvSetupController({
      links: net.links,
      link: { hosts: silent.hosts, port: silent.port, key },
      server: SERVER,
      approve: async () => undefined,
      schedule: clock.schedule,
    });

    await flushMicrotasks();
    expect(phone.getState()).toEqual({ kind: "connecting" });
    clock.advance(PHONE_SETUP_HELLO_TIMEOUT_MS);
    expect(phone.getState()).toMatchObject({ kind: "failed", canRetry: false });
    phone.dispose();
  });

  it("drops late approval answers after the phone leaves the screen", async () => {
    const net = createMemoryNetwork();
    const approveBox = createDeferredBox<void>();
    const states: Array<string> = [];

    const tv = createTvSetupController({
      links: net.links,
      scheme: "movies",
      tvName: "Apple TV (Movies)",
      hasServer: false,
      active: true,
      onConnect: () => {
        tv.setConditions({ hasServer: true, active: true });
      },
      probe: async () => ({ ok: true, connection: SERVER }),
    });

    await flushMicrotasks();
    const waiting = tv.getState();

    if (waiting.kind !== "waiting") throw new Error("expected waiting");

    const phone = createPhoneTvSetupController({
      links: net.links,
      link: requireLink(waiting.code),
      server: SERVER,
      approve: () =>
        new Promise<void>((resolve) => {
          approveBox.resolve = resolve;
        }),
    });

    phone.subscribe((next) => states.push(next.kind));

    await flushMicrotasks();
    phone.confirm();
    await flushMicrotasks();
    tv.sendUserCode("HD5R-5GTL");
    await flushMicrotasks();

    // Person leaves while `approve` is still in flight.
    phone.dispose();
    await flushMicrotasks();

    const sentBefore = net.sentToTv.length;
    const statesBefore = states.length;

    approveBox.resolve?.();
    await flushMicrotasks();

    expect(net.sentToTv.length).toBe(sentBefore);
    expect(states.length).toBe(statesBefore);
    expect(tv.getState()).toEqual({ kind: "off" });

    tv.dispose();
  });
});
