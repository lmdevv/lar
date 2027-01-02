/**
 * Native Apple `LocalLinks` implementation backed by `LocalLinkModule` (`packages/mobile-core/ios`).
 */
import { requireNativeModule } from "expo";
import type { EventEmitter } from "expo";

import type {
  ListeningLocalLink,
  LocalLinkHandle,
  LocalLinkHandlers,
  LocalLinks,
} from "./local-links";

interface LocalLinkEvent {
  readonly id: string;
  readonly kind: "open" | "message" | "closed";
  readonly text?: string;
}

interface NativeLocalLinkModule extends EventEmitter<{
  readonly onEvent: (event: LocalLinkEvent) => void;
}> {
  readonly randomKey: () => string;
  readonly listen: (
    id: string,
    key: string,
  ) => Promise<{ readonly port: number; readonly hosts: ReadonlyArray<string> }>;
  readonly connect: (id: string, key: string, hosts: ReadonlyArray<string>, port: number) => void;
  readonly send: (id: string, text: string) => void;
  readonly close: (id: string) => void;
}

interface Entry {
  readonly handlers: LocalLinkHandlers;
  ready: boolean;
  closed: boolean;
}

let nativeModule: NativeLocalLinkModule | null = null;

let subscribed = false;

let nextId = 0;

const entries = new Map<string, Entry>();

const dispatchEvent = (event: LocalLinkEvent): void => {
  const entry = entries.get(event.id);

  if (entry === undefined) return;

  if (event.kind === "closed") {
    entries.delete(event.id);

    if (entry.closed || !entry.ready) return;

    entry.closed = true;
    entry.handlers.onClose();

    return;
  }

  if (entry.closed || !entry.ready) return;

  if (event.kind === "open") {
    entry.handlers.onOpen();

    return;
  }

  if (event.text !== undefined) {
    entry.handlers.onMessage(event.text);
  }
};

const loadNative = (): NativeLocalLinkModule => {
  const mod = (nativeModule ??= requireNativeModule<NativeLocalLinkModule>("LocalLink"));

  if (!subscribed) {
    subscribed = true;
    mod.addListener("onEvent", dispatchEvent);
  }

  return mod;
};

const allocateId = (): string => {
  nextId += 1;

  return String(nextId);
};

/** Native `LocalLinks` adapter over the `LocalLink` Expo module. */
export const expoLocalLinks: LocalLinks = {
  randomKey: (): string => loadNative().randomKey(),

  listen: async (key: string, handlers: LocalLinkHandlers): Promise<ListeningLocalLink> => {
    const mod = loadNative();
    const id = allocateId();
    const entry: Entry = { handlers, ready: false, closed: false };

    entries.set(id, entry);

    try {
      const { hosts, port } = await mod.listen(id, key);

      if (!entries.has(id)) {
        throw new Error("Local link closed while starting listener");
      }

      entry.ready = true;

      return {
        hosts,
        port,
        send: (text) => {
          if (!entry.closed) mod.send(id, text);
        },
        close: () => {
          if (entry.closed) return;

          entry.closed = true;
          entries.delete(id);
          mod.close(id);
        },
      };
    } catch (cause) {
      entry.closed = true;
      entries.delete(id);
      throw cause;
    }
  },

  connect: (
    key: string,
    hosts: ReadonlyArray<string>,
    port: number,
    handlers: LocalLinkHandlers,
  ): LocalLinkHandle => {
    const mod = loadNative();
    const id = allocateId();
    const entry: Entry = { handlers, ready: true, closed: false };

    entries.set(id, entry);
    mod.connect(id, key, [...hosts], port);

    return {
      send: (text) => {
        if (!entry.closed) mod.send(id, text);
      },
      close: () => {
        if (entry.closed) return;

        entry.closed = true;
        entries.delete(id);
        mod.close(id);
      },
    };
  },
};
