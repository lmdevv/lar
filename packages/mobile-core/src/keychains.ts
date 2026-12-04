import type { PlatformOptions, SharedStore } from "@lar-media/sdk/promise";

import { KeychainWriteFailed } from "./keychain";
import type { Keychain } from "./keychain";

/** The calls the keychains make on expo-secure-store, which the app passes in as itself. */
export interface SecureStoreModule {
  /**
   * The class that keeps an item readable while the device is locked, once it has been unlocked
   * after a restart, and never restores it to another device from a backup.
   */
  readonly AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: number;
  readonly getItem: (key: string, options: StoreOptions) => string | null;
  readonly setItem: (key: string, value: string, options: StoreOptions) => void;
  readonly getItemAsync: (key: string, options: StoreOptions) => Promise<string | null>;
  readonly setItemAsync: (key: string, value: string, options: StoreOptions) => Promise<void>;
  readonly deleteItemAsync: (key: string, options: StoreOptions) => Promise<void>;
}

/**
 * The options each call names: the keychain access group the item belongs to, if any, and the
 * accessibility class a write stores it in.
 */
export interface StoreOptions {
  readonly accessGroup?: string;
  readonly keychainAccessible?: number;
}

/** A store the SDK keeps one client's session in, under one key. */
export type SessionStore = Exclude<NonNullable<PlatformOptions["storage"]>, SharedStore>;

/**
 * The keychain access groups an app uses, each with its Team ID, such as
 * `J9DZZ82K23.dev.lmdevv.lar.movies`. Null for both in a build without a Team ID.
 */
export interface KeychainGroups {
  /** The app's private group: its session, its device code, and its own records (D48). */
  readonly own: string | null;
  /** The phone's shared group: only the server's address, the user id, and the grant (D48). */
  readonly shared: string | null;
}

/** An app's keychains. */
export interface Keychains {
  /** The app's own records, in its private group. */
  readonly own: Keychain;
  /** The phone's shared record, in the shared group; the own keychain when that cannot be written. */
  readonly shared: Keychain;
  /** False when the build cannot write the shared group and the app keeps the record itself. */
  readonly sharesWithApps: boolean;
  /** The platform client's session store, in the app's private group. */
  readonly sessions: SessionStore;
}

/**
 * Every item is stored after-first-unlock, so iOS can wake the app while the phone is locked, for
 * background audio, a finished download, or a relaunch, and it still reads the sign-in.
 */
const optionsFor = (store: SecureStoreModule, group: string | null): StoreOptions => {
  const keychainAccessible = store.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY;

  return group === null ? { keychainAccessible } : { accessGroup: group, keychainAccessible };
};

/**
 * A keychain in one access group. Every call names the group: an item written without one lands
 * in the first group the app's entitlement lists, which could be the shared one. A best-effort
 * write the keychain refuses, as while the device is locked, holds in memory until a later write
 * lands or the app quits; a durable write throws instead and holds nothing. Only refused writes
 * are held, so values another app writes to the shared group are read fresh.
 */
const keychainIn = (store: SecureStoreModule, options: StoreOptions): Keychain => {
  const refused = new Map<string, string | null>();

  // Clearing writes an empty value synchronously rather than deleting, so a clear followed by a
  // write can never land out of order.
  const persist = (key: string, value: string | null): void => {
    store.setItem(key, value ?? "", options);
    refused.delete(key);
  };

  return {
    read: (key) => {
      const held = refused.get(key);

      if (held !== undefined) return held;

      try {
        const value = store.getItem(key, options);

        return value === "" ? null : value;
      } catch {
        return null;
      }
    },
    write: (key, value) => {
      try {
        persist(key, value);
      } catch {
        refused.set(key, value);
      }
    },
    writeDurably: (key, value) => {
      try {
        persist(key, value);
      } catch (cause) {
        // A held value would let this launch read what a later one never could.
        refused.delete(key);

        throw new KeychainWriteFailed({
          key,
          message: `The keychain refused ${key}: ${cause instanceof Error ? cause.message : String(cause)}`,
        });
      }
    },
  };
};

const PROBE_KEY = "lar.probe";

/**
 * Opens an app's keychains over `store` in `groups` (D48). A build that cannot write the shared
 * group, such as a simulator build without a team, keeps the shared record in its own group and
 * works alone.
 */
export const openKeychains = (store: SecureStoreModule, groups: KeychainGroups): Keychains => {
  const ownOptions = optionsFor(store, groups.own);
  const own = keychainIn(store, ownOptions);

  const sessions: SessionStore = {
    getItem: (key) => store.getItemAsync(key, ownOptions),
    setItem: (key, value) => store.setItemAsync(key, value, ownOptions),
    removeItem: (key) => store.deleteItemAsync(key, ownOptions),
  };

  if (groups.shared === null) return { own, shared: own, sharesWithApps: false, sessions };

  // The probe runs at open, ahead of the first render's shared read. Deferred to the first shared
  // write, it could meet a phone locked since launch and send the grant to the private group,
  // where no other app reads it.
  const sharedOptions = optionsFor(store, groups.shared);

  try {
    store.setItem(PROBE_KEY, "1", sharedOptions);
  } catch {
    return { own, shared: own, sharesWithApps: false, sessions };
  }

  return { own, shared: keychainIn(store, sharedOptions), sharesWithApps: true, sessions };
};

/**
 * The shared group's name after the Team ID. Every Lar app lists it in its
 * `keychain-access-groups` entitlement, after its own group, so they share one sign-in (D48).
 */
const SHARED_GROUP = "dev.lmdevv.lar";

/**
 * The keychain groups of the app `bundleId` signed with `team`: its private group, named for the
 * app, and the shared one. A build without a Team ID names neither.
 */
export const groupsFor = (team: string | null, bundleId: string | null): KeychainGroups =>
  team === null
    ? { own: null, shared: null }
    : {
        own: bundleId === null ? null : `${team}.${bundleId}`,
        shared: `${team}.${SHARED_GROUP}`,
      };
