import { describe, expect, it } from "vitest";

import { ASK_AFTER_MS, askBeforeLeaving, asksBeforeLeaving } from "./leave-warning";

/** One page over a client whose waiting change, connection, and clock the test sets. */
const openPage = () => {
  let waitingSince: number | null = null;
  let connected = true;
  let now = Date.UTC(2026, 11, 27, 12);
  const changed = new Set<() => void>();
  const connection = new Set<() => void>();
  const events = new EventTarget();
  const onPage = new Set<unknown>();

  const page: EventTarget = {
    addEventListener: (type, listener) => {
      events.addEventListener(type, listener);
      onPage.add(listener);
    },
    removeEventListener: (type, listener) => {
      events.removeEventListener(type, listener);
      onPage.delete(listener);
    },
    dispatchEvent: (event) => events.dispatchEvent(event),
  };

  const stop = askBeforeLeaving(
    page,
    {
      changes: {
        waitingSince: () => waitingSince,
        subscribe: (listener) => {
          changed.add(listener);

          return () => changed.delete(listener);
        },
      },
      onConnection: (listener) => {
        // Never within the call, as the platform client tells it.
        const tell = () => {
          queueMicrotask(() => {
            if (connection.has(tell)) listener({ connected, pendingMutations: 0, waitingSince });
          });
        };

        connection.add(tell);
        tell();

        return () => Promise.resolve(void connection.delete(tell));
      },
    },
    () => now,
  );

  const tellChanged = () => {
    for (const listener of changed) listener();
  };

  return {
    stop,
    send: () => {
      waitingSince = now;
      tellChanged();
    },
    settle: () => {
      waitingSince = null;
      tellChanged();
    },
    connect: async (next: boolean) => {
      connected = next;

      for (const tell of connection) tell();
      await Promise.resolve();
    },
    wait: (ms: number) => {
      now += ms;
    },
    asks: () => !page.dispatchEvent(new Event("beforeunload", { cancelable: true })),
    listeners: () => ({ page: onPage.size, connection: connection.size }),
  };
};

describe("askBeforeLeaving", () => {
  it("asks once a change has waited a second on an open connection, and not before", () => {
    const page = openPage();

    page.send();
    expect(page.asks()).toBe(false);
    page.wait(ASK_AFTER_MS - 1);
    expect(page.asks()).toBe(false);
    page.wait(1);
    expect(page.asks()).toBe(true);
  });

  it("asks at once while the connection is down, before or after the change went out", async () => {
    const page = openPage();

    await page.connect(false);
    page.send();
    expect(page.asks()).toBe(true);
    await page.connect(true);
    expect(page.asks()).toBe(false);
    await page.connect(false);
    expect(page.asks()).toBe(true);
  });

  it("listens for the page's end only while a change waits, and for nothing once stopped", () => {
    const page = openPage();

    expect(page.listeners()).toStrictEqual({ page: 0, connection: 1 });

    for (let change = 0; change < 2; change += 1) {
      page.send();
      page.wait(ASK_AFTER_MS);
      expect(page.asks()).toBe(true);
      page.settle();
      expect(page.asks()).toBe(false);
      expect(page.listeners().page).toBe(0);
    }

    page.send();
    expect(page.listeners().page).toBe(1);
    page.stop();
    page.wait(ASK_AFTER_MS);
    expect(page.asks()).toBe(false);
    expect(page.listeners()).toStrictEqual({ page: 0, connection: 0 });
  });
});

describe("asksBeforeLeaving", () => {
  it("leaves out Electron, which would keep the window open without a question", () => {
    const chrome =
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/150.0.0.0 Safari/537.36";

    expect(asksBeforeLeaving(chrome)).toBe(true);
    expect(asksBeforeLeaving(chrome.replace("Safari", "Electron/45.0.0 Safari"))).toBe(false);
  });
});
