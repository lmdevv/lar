import { Predicate } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";

import { answeringTabs, browserListens, lockedTabs } from "./browser-storage";
import type { ListenLocks, OpenTabs } from "./browser-storage";
import type { EndedListen, ListenStore } from "./playback-controller";

/** `localStorage` as one origin's tabs share it. */
class MemoryStorage {
  readonly #items = new Map<string, string>();

  get length(): number {
    return this.#items.size;
  }

  key = (index: number): string | null => [...this.#items.keys()][index] ?? null;

  getItem = (key: string): string | null => this.#items.get(key) ?? null;

  setItem = (key: string, value: string): void => {
    this.#items.set(key, value);
  };

  removeItem = (key: string): void => {
    this.#items.delete(key);
  };
}

/**
 * Web Locks as a browser keeps them across an origin's tabs: one holder per name, an `ifAvailable`
 * request answers null while another holds it, any other request waits its turn, and a tab that
 * closes lets go of every lock it holds.
 */
class BrowserLocks {
  readonly #holders = new Map<string, string>();
  readonly #waiting = new Map<string, Array<() => void>>();
  readonly #closes = new Map<string, PromiseWithResolvers<void>>();

  /** The open tabs as the tab named `tab` tells them apart with these locks. */
  tab = (tab: string): OpenTabs => lockedTabs(this.#locks(tab));

  #locks = (tab: string): ListenLocks => ({
    request: async (name, options, callback) => {
      if (this.#holders.has(name)) {
        if (options.ifAvailable === true) {
          await callback(null);

          return;
        }

        await new Promise<void>((granted) => {
          this.#waiting.set(name, [...(this.#waiting.get(name) ?? []), granted]);
        });
      }

      this.#holders.set(name, tab);

      try {
        await Promise.race([callback({ name }), this.#closing(tab).promise]);
      } finally {
        this.#holders.delete(name);
        this.#waiting.get(name)?.shift()?.();
      }
    },
  });

  /** Closes `tab`, which lets go of every lock it holds. */
  close = (tab: string): void => {
    this.#closing(tab).resolve();
  };

  #closing(tab: string): PromiseWithResolvers<void> {
    const known = this.#closes.get(tab);

    if (known !== undefined) return known;
    const closing = Promise.withResolvers<void>();

    this.#closes.set(tab, closing);

    return closing;
  }
}

const settle = (): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, 0);
  });

/** Holds only the roll call's timer; the channel still delivers its messages for real. */
const holdRollCallTimer = (): void => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
};

const listenTo = (trackId: string): EndedListen => ({
  trackId,
  playbackId: `${trackId}-playback`,
  startedAt: 1_000,
  endedAt: 2_000,
  heardMs: 1_000,
  end: "skipped",
  autoplay: false,
  session: false,
  utcOffsetMinutes: -300,
});

describe("browserListens", () => {
  it("gives a later tab what a closed tab kept, once, and never what a live tab keeps", async () => {
    const storage = new MemoryStorage();
    const locks = new BrowserLocks();
    const first = browserListens(storage, locks.tab("first"), "ana");

    expect(await first.takeLeft()).toStrictEqual([]);
    first.keep([listenTo("a")]);

    const second = browserListens(storage, locks.tab("second"), "ana");

    expect(await second.takeLeft()).toStrictEqual([]);

    locks.close("first");
    await settle();
    const third = browserListens(storage, locks.tab("third"), "ana");

    expect(await third.takeLeft()).toStrictEqual([listenTo("a")]);
    expect(await browserListens(storage, locks.tab("fourth"), "ana").takeLeft()).toStrictEqual([]);

    // The tab that took them closes before it keeps its own: they wait for the next tab.
    locks.close("third");
    await settle();

    expect(await browserListens(storage, locks.tab("fifth"), "ana").takeLeft()).toStrictEqual([
      listenTo("a"),
    ]);
  });

  it("keeps each person's starts apart", async () => {
    const storage = new MemoryStorage();
    const locks = new BrowserLocks();
    const ana = browserListens(storage, locks.tab("ana's"), "ana");

    await ana.takeLeft();
    ana.keep([listenTo("a")]);
    locks.close("ana's");
    await settle();

    expect(await browserListens(storage, locks.tab("sam's"), "sam").takeLeft()).toStrictEqual([]);
    expect(await browserListens(storage, locks.tab("ana's again"), "ana").takeLeft()).toStrictEqual(
      [listenTo("a")],
    );
  });

  it("drops what a closed tab left that it can't read", async () => {
    const storage = new MemoryStorage();
    const locks = new BrowserLocks();

    storage.setItem("music.listens.v1:ana:gone", "{not json");

    expect(await browserListens(storage, locks.tab("next"), "ana").takeLeft()).toStrictEqual([]);
    expect(storage.length).toBe(0);
  });

  it("keeps nothing past the tab when the browser refuses its lock", async () => {
    const storage = new MemoryStorage();

    const refusing: ListenLocks = {
      request: () => Promise.reject(new DOMException("Refused", "SecurityError")),
    };

    const kept = browserListens(storage, lockedTabs(refusing), "ana");

    expect(await kept.takeLeft()).toStrictEqual([]);
    kept.keep([listenTo("a")]);
    expect(storage.length).toBe(0);
  });

  it("keeps starts only while the tab lives without a way to tell open tabs", async () => {
    const storage = new MemoryStorage();
    const kept = browserListens(storage, null, "ana");

    kept.keep([listenTo("a")]);

    expect(await kept.takeLeft()).toStrictEqual([listenTo("a")]);
    expect(await browserListens(storage, null, "ana").takeLeft()).toStrictEqual([]);
    expect(storage.length).toBe(0);
  });

  it("releases a held Web Lock when close() is called", async () => {
    const storage = new MemoryStorage();
    const locks = new BrowserLocks();
    const first = browserListens(storage, locks.tab("first"), "ana");

    expect(await first.takeLeft()).toStrictEqual([]);
    first.keep([listenTo("a")]);
    first.close?.();
    await settle();

    expect(await browserListens(storage, locks.tab("second"), "ana").takeLeft()).toStrictEqual([
      listenTo("a"),
    ]);
  });

  it("does not let a disposed locked store claim saved listens during an immediate remount race", async () => {
    const storage = new MemoryStorage();

    // A prior closed tab left an unsent listen in storage.
    storage.setItem("music.listens.v1:ana:prior", JSON.stringify([listenTo("pending")]));

    // Hold grants are deferred so close() lands before the lock callback executes.
    const pendingGrants: Array<() => void> = [];
    const activeLocks = new Set<string>();

    const deferredLocks: ListenLocks = {
      request: async (name, options, callback) => {
        if (options.ifAvailable === true) {
          if (activeLocks.has(name)) {
            await callback(null);

            return;
          }

          await new Promise<void>((resolve) => {
            pendingGrants.push(resolve);
          });
          activeLocks.add(name);

          try {
            await callback({ name });
          } finally {
            activeLocks.delete(name);
          }

          return;
        }

        await new Promise<void>((resolve) => {
          pendingGrants.push(resolve);
        });
        activeLocks.add(name);

        try {
          await callback({ name });
        } finally {
          activeLocks.delete(name);
        }
      },
    };

    const drainGrants = async (): Promise<void> => {
      const next = pendingGrants.shift();

      if (next === undefined) return;
      next();
      await settle();

      return drainGrants();
    };

    const disposed = browserListens(storage, lockedTabs(deferredLocks), "ana");
    const disposedTake = disposed.takeLeft();

    // Dispose immediately before its initial hold grant lands (e.g. React StrictMode remount).
    disposed.close?.();

    const replacement = browserListens(storage, lockedTabs(deferredLocks), "ana");
    const replacementTake = replacement.takeLeft();

    await drainGrants();

    expect(await disposedTake).toStrictEqual([]);
    expect(await replacementTake).toStrictEqual([listenTo("pending")]);

    // Also cover close() arriving after hold() succeeded while takeClosed's lock request is in flight.
    replacement.keep([listenTo("after-hold")]);
    replacement.close?.();
    await settle();

    const secondDisposed = browserListens(storage, lockedTabs(deferredLocks), "ana");
    const secondDisposedTake = secondDisposed.takeLeft();

    // Grant only secondDisposed's hold so it enters takeClosed, then close it before takeClosed grants.
    pendingGrants.shift()?.();
    await settle();
    secondDisposed.close?.();

    const thirdReplacement = browserListens(storage, lockedTabs(deferredLocks), "ana");
    const thirdReplacementTake = thirdReplacement.takeLeft();

    await drainGrants();

    expect(await secondDisposedTake).toStrictEqual([]);
    expect(await thirdReplacementTake).toStrictEqual([listenTo("after-hold")]);
    thirdReplacement.close?.();
  });
});

describe("browserListens without Web Locks, as on plain http", () => {
  const channels: Array<BroadcastChannel> = [];

  /** A tab of the origin, with its own channel to the others; closing it closes the channel. */
  const openTab = () => {
    const channel = new BroadcastChannel("music.listens.v1");

    channels.push(channel);

    const tabs = answeringTabs(channel);

    /** Settles once `count` open tabs answered this tab's roll call, after `tabs` heard each. */
    const answers = (count: number): Promise<void> =>
      new Promise((resolve) => {
        let left = count;

        const onMessage = ({ data }: MessageEvent<unknown>): void => {
          if (!Predicate.hasProperty(data, "kind") || data.kind !== "open") return;
          left -= 1;

          if (left > 0) return;
          channel.removeEventListener("message", onMessage);
          resolve();
        };

        channel.addEventListener("message", onMessage);
      });

    return { tabs, answers, close: () => channel.close() };
  };

  afterEach(() => {
    vi.useRealTimers();

    for (const channel of channels.splice(0)) channel.close();
  });

  it("gives a later tab what a closed tab kept, and never what a live tab keeps", async () => {
    holdRollCallTimer();
    const storage = new MemoryStorage();

    /** What `store` in `tab` takes once the `live` other tabs answered and its roll call is over. */
    const takeLeft = async (
      tab: ReturnType<typeof openTab>,
      store: ListenStore,
      live: number,
    ): Promise<ReadonlyArray<EndedListen>> => {
      const answered = tab.answers(live);
      const taken = store.takeLeft();

      await answered;
      await vi.advanceTimersByTimeAsync(1_000);

      return taken;
    };

    const first = openTab();
    const firstStore = browserListens(storage, first.tabs, "ana");

    expect(await firstStore.takeLeft()).toStrictEqual([]);
    firstStore.keep([listenTo("a")]);

    const second = openTab();
    const secondStore = browserListens(storage, second.tabs, "ana");

    expect(await takeLeft(second, secondStore, 1)).toStrictEqual([]);
    secondStore.keep([listenTo("b")]);

    first.close();

    const third = openTab();
    const thirdStore = browserListens(storage, third.tabs, "ana");

    expect(await takeLeft(third, thirdStore, 1)).toStrictEqual([listenTo("a")]);

    const fourth = openTab();
    const fourthStore = browserListens(storage, fourth.tabs, "ana");

    expect(await takeLeft(fourth, fourthStore, 2)).toStrictEqual([]);
  });

  it("closes the BroadcastChannel and holds no slot after close()", async () => {
    const channel = new BroadcastChannel("music.listens.v1.close-test");

    channels.push(channel);

    const tabs = answeringTabs(channel);

    expect(await tabs.hold("slot-1")).toBe(true);

    tabs.close();

    const post: (message: { readonly kind: "asking" }) => void = channel.postMessage.bind(channel);

    expect(() => post({ kind: "asking" })).toThrow();
    expect(await tabs.hold("slot-2")).toBe(false);
  });

  it("closes the underlying tabs when browserListens.close() runs or storage is unavailable", async () => {
    const storage = new MemoryStorage();
    const first = openTab();
    const firstStore = browserListens(storage, first.tabs, "ana");

    expect(await firstStore.takeLeft()).toStrictEqual([]);
    firstStore.keep([listenTo("a")]);
    firstStore.close?.();

    expect(await browserListens(storage, openTab().tabs, "ana").takeLeft()).toStrictEqual([
      listenTo("a"),
    ]);

    let closed = false;

    const tracked: OpenTabs = {
      hold: () => Promise.resolve(true),
      takeClosed: () => Promise.resolve(),
      close: () => {
        closed = true;
      },
    };

    browserListens(null, tracked, "ana");
    expect(closed).toBe(true);
  });

  it("aborts an in-flight roll call on close() and leaves saved listens in storage", async () => {
    holdRollCallTimer();
    const storage = new MemoryStorage();
    const left = JSON.stringify([listenTo("pending")]);

    storage.setItem("music.listens.v1:ana:prior", left);

    const disposed = browserListens(storage, openTab().tabs, "ana");
    const disposedTake = disposed.takeLeft();

    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    disposed.close?.();

    // The clock stands still, so the take settles only when close() ends the roll call.
    expect(await disposedTake).toStrictEqual([]);
    expect(storage.getItem("music.listens.v1:ana:prior")).toBe(left);
  });
});
