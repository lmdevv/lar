import { describe, expect, it, vi } from "vitest";

import { createRadioFullscreen, type FullscreenHost } from "./radio-fullscreen";

interface FakeFullscreenHost {
  readonly host: FullscreenHost;
  readonly requestCalls: () => number;
  readonly exitCalls: () => number;
  readonly subscriberCount: () => number;
  readonly setFullscreenElement: (element: "none" | "root" | "other") => void;
  readonly emitChange: () => void;
}

const createFakeHost = ({
  enabled = true,
  initial = "none",
  request = async (setRoot: () => void) => {
    setRoot();
  },
}: {
  readonly enabled?: boolean;
  readonly initial?: "none" | "root" | "other";
  readonly request?: (setRoot: () => void) => Promise<void>;
} = {}): FakeFullscreenHost => {
  let current: "none" | "root" | "other" = initial;
  let requests = 0;
  let exits = 0;
  const listeners = new Set<() => void>();

  const emitChange = () => {
    for (const listener of listeners) listener();
  };

  const setRoot = () => {
    current = "root";
    emitChange();
  };

  const host: FullscreenHost = {
    isEnabled: () => enabled,
    hasFullscreen: () => current !== "none",
    isRootFullscreen: () => current === "root",
    request: () => {
      requests += 1;

      return request(setRoot);
    },
    exit: () => {
      exits += 1;
      current = "none";
      emitChange();

      return Promise.resolve();
    },
    subscribe: (listener) => {
      listeners.add(listener);

      return () => {
        listeners.delete(listener);
      };
    },
  };

  return {
    host,
    requestCalls: () => requests,
    exitCalls: () => exits,
    subscriberCount: () => listeners.size,
    setFullscreenElement: (element) => {
      current = element;
    },
    emitChange,
  };
};

const flushMicrotasks = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
};

describe("createRadioFullscreen", () => {
  it("enters root fullscreen and releases it on explicit exit without firing external exit", async () => {
    const fake = createFakeHost();
    const onExternalExit = vi.fn();
    const controller = createRadioFullscreen(fake.host, onExternalExit);

    controller.enter();
    await flushMicrotasks();

    expect(fake.requestCalls()).toBe(1);
    expect(fake.host.isRootFullscreen()).toBe(true);
    expect(onExternalExit).not.toHaveBeenCalled();

    controller.exit();
    await flushMicrotasks();

    expect(fake.exitCalls()).toBe(1);
    expect(fake.host.isRootFullscreen()).toBe(false);
    expect(onExternalExit).not.toHaveBeenCalled();

    controller.dispose();
    expect(fake.subscriberCount()).toBe(0);
  });

  it("collapses via onExternalExit when browser fullscreen exits externally (e.g. Escape)", async () => {
    const fake = createFakeHost();
    const onExternalExit = vi.fn();
    const controller = createRadioFullscreen(fake.host, onExternalExit);

    controller.enter();
    await flushMicrotasks();
    expect(fake.host.isRootFullscreen()).toBe(true);

    fake.setFullscreenElement("none");
    fake.emitChange();

    expect(onExternalExit).toHaveBeenCalledTimes(1);

    controller.exit();
    expect(fake.exitCalls()).toBe(0);

    controller.dispose();
  });

  it("stays in full-viewport fallback when browser fullscreen is unavailable or rejected", async () => {
    const disabled = createFakeHost({ enabled: false });
    const onDisabledExit = vi.fn();
    const disabledController = createRadioFullscreen(disabled.host, onDisabledExit);

    disabledController.enter();
    await flushMicrotasks();

    expect(disabled.requestCalls()).toBe(0);
    expect(onDisabledExit).not.toHaveBeenCalled();
    disabledController.exit();
    expect(disabled.exitCalls()).toBe(0);
    disabledController.dispose();

    const rejected = createFakeHost({
      request: () => Promise.reject(new Error("Permission denied")),
    });

    const onRejectedExit = vi.fn();
    const rejectedController = createRadioFullscreen(rejected.host, onRejectedExit);

    rejectedController.enter();
    await flushMicrotasks();

    expect(rejected.requestCalls()).toBe(1);
    expect(onRejectedExit).not.toHaveBeenCalled();
    rejectedController.exit();
    expect(rejected.exitCalls()).toBe(0);
    rejectedController.dispose();
  });

  it("does not take over or exit pre-existing fullscreen owned outside radio", async () => {
    const fake = createFakeHost({ initial: "root" });
    const onExternalExit = vi.fn();
    const controller = createRadioFullscreen(fake.host, onExternalExit);

    controller.enter();
    await flushMicrotasks();

    expect(fake.requestCalls()).toBe(0);

    controller.exit();
    expect(fake.exitCalls()).toBe(0);
    expect(fake.host.isRootFullscreen()).toBe(true);

    fake.setFullscreenElement("none");
    fake.emitChange();
    expect(onExternalExit).not.toHaveBeenCalled();

    controller.dispose();
  });

  it("releases fullscreen if closed or disposed while requestFullscreen is still pending", async () => {
    const deferred = Promise.withResolvers<void>();

    const fake = createFakeHost({
      request: async (setRoot) => {
        await deferred.promise;
        setRoot();
      },
    });

    const onExternalExit = vi.fn();
    const controller = createRadioFullscreen(fake.host, onExternalExit);

    controller.enter();
    expect(fake.requestCalls()).toBe(1);

    controller.exit();
    deferred.resolve();
    await flushMicrotasks();

    expect(fake.exitCalls()).toBe(1);
    expect(fake.host.isRootFullscreen()).toBe(false);
    expect(onExternalExit).not.toHaveBeenCalled();

    controller.dispose();
  });

  it("releases owned fullscreen and unsubscribes on dispose (leave or unmount)", async () => {
    const fake = createFakeHost();
    const onExternalExit = vi.fn();
    const controller = createRadioFullscreen(fake.host, onExternalExit);

    controller.enter();
    await flushMicrotasks();
    expect(fake.host.isRootFullscreen()).toBe(true);

    controller.dispose();
    await flushMicrotasks();

    expect(fake.exitCalls()).toBe(1);
    expect(fake.host.isRootFullscreen()).toBe(false);
    expect(fake.subscriberCount()).toBe(0);
    expect(onExternalExit).not.toHaveBeenCalled();
  });
});
