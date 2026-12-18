import type { BrowserDevice, SharedStore, SharedTransaction } from "@lar-media/sdk/promise";
import { describe, expect, it } from "vitest";

import { openBrowserStore } from "./browser-session";

interface PendingRead {
  readonly resolve: (device: BrowserDevice | null) => void;
}

const deviceJson = (device: BrowserDevice | null): string | undefined =>
  device === null ? undefined : JSON.stringify(device);

const txOf = (raw: string | undefined): SharedTransaction => ({
  get: (key) => Promise.resolve(key === "lar.device" ? raw : undefined),
  set: () => Promise.resolve(),
  remove: () => Promise.resolve(),
  keys: () => Promise.resolve(raw === undefined ? [] : ["lar.device"]),
});

/**
 * A `SharedStore` whose initial read returns `initial` immediately and whose subsequent reads
 * wait until the test resolves them, so overlapping refreshes can settle in any order.
 */
const controllableStore = (initial: BrowserDevice | null) => {
  const listeners = new Set<() => void>();
  const pending: Array<PendingRead> = [];
  let initialDone = false;

  const store: SharedStore = {
    read: async (run) => {
      if (!initialDone) {
        initialDone = true;

        return run(txOf(deviceJson(initial)));
      }

      const deferred = Promise.withResolvers<BrowserDevice | null>();

      pending.push({ resolve: deferred.resolve });

      return run(txOf(deviceJson(await deferred.promise)));
    },
    write: (run) => run(txOf(undefined)),
    subscribe: (onChange) => {
      listeners.add(onChange);

      return () => {
        listeners.delete(onChange);
      };
    },
  };

  const notify = (): void => {
    for (const listener of listeners) listener();
  };

  return { store, pending, notify };
};

const flush = (): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, 0);
  });

const device = (sequence: number): BrowserDevice => ({
  id: "device-1",
  code: "ABCD",
  sequence,
});

describe("openBrowserStore", () => {
  it("keeps the newer device when overlapping refreshes resolve out of order", async () => {
    const { store, pending, notify } = controllableStore(device(1));
    const browser = await openBrowserStore(store);
    const seen: Array<BrowserDevice | null> = [];

    browser.subscribe(() => {
      seen.push(browser.device());
    });

    expect(browser.device()).toStrictEqual(device(1));

    notify();
    notify();
    expect(pending).toHaveLength(2);

    pending[1]?.resolve(device(3));
    await flush();

    expect(browser.device()).toStrictEqual(device(3));
    expect(seen).toStrictEqual([device(3)]);

    pending[0]?.resolve(device(2));
    await flush();

    expect(browser.device()).toStrictEqual(device(3));
    expect(seen).toStrictEqual([device(3)]);
  });

  it("ignores a stale read that resolves before a newer in-flight refresh", async () => {
    const { store, pending, notify } = controllableStore(device(1));
    const browser = await openBrowserStore(store);
    const seen: Array<BrowserDevice | null> = [];

    browser.subscribe(() => {
      seen.push(browser.device());
    });

    notify();
    notify();
    expect(pending).toHaveLength(2);

    pending[0]?.resolve(device(2));
    await flush();

    expect(browser.device()).toStrictEqual(device(1));
    expect(seen).toStrictEqual([]);

    pending[1]?.resolve(device(3));
    await flush();

    expect(browser.device()).toStrictEqual(device(3));
    expect(seen).toStrictEqual([device(3)]);
  });

  it("holds no device and rejects reads and writes without IndexedDB", async () => {
    const browser = await openBrowserStore(null);

    expect(browser.device()).toBeNull();
    await expect(browser.sessions.read(() => Promise.resolve("x"))).rejects.toThrow(
      "This browser can't keep a sign-in right now",
    );
    await expect(browser.sessions.write(() => Promise.resolve("x"))).rejects.toThrow(
      "This browser can't keep a sign-in right now",
    );
  });
});
