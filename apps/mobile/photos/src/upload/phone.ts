import type { KeychainGroups, SessionStore } from "@lar-media/mobile-core/keychains";
import type { ServerConnection } from "@lar-media/mobile-core/server";

import { lossOf } from "./progress";
import type { PhoneProgress, ToldProgress } from "./progress";

type StoreRenewal = Awaited<ReturnType<NonNullable<SessionStore["renew"]>>>;

/**
 * The app's native sender (`modules/photo-sender`). It keeps the app's session, which it alone
 * renews, and sends what was picked by itself, also while this JavaScript does not run.
 */
export interface PhotoSender {
  readonly readSession: (server: string) => Promise<string | null>;
  readonly saveSession: (
    server: string,
    convexUrl: string,
    session: string,
    group: string | null,
  ) => Promise<void>;
  readonly renewSession: (held: string) => Promise<StoreRenewal>;
  /** Lets go of a session. Nothing more is sent, and what its person picked waits for them to sign in again. */
  readonly letGoOfSession: () => Promise<void>;
  /** Forgets the session and everything that was picked; fails when the keychain keeps the session. */
  readonly forget: () => Promise<void>;
  /** Shows iOS's picker, and sends what the person picks; whether they picked anything. */
  readonly pick: () => Promise<boolean>;
  readonly progress: () => Promise<ToldProgress>;
  readonly tryAgain: () => Promise<void>;
  /** Takes photos out, by their IDs. */
  readonly drop: (photos: ReadonlyArray<string>) => Promise<void>;
  /** Takes out all that is on its way. */
  readonly stop: () => Promise<void>;
  /** Forgets the count of what is in the vault, once nothing is on its way. */
  readonly clearDone: () => Promise<void>;
  /** Takes out all that is over, also the photos that were not uploaded. */
  readonly clear: () => Promise<void>;
  readonly addListener: (
    event: "onProgress",
    listener: (told: ToldProgress) => void,
  ) => { readonly remove: () => void };
}

/** What the app uses of its sender. */
export interface Phone {
  /** Where the SDK keeps the session of a server, whose renewals the sender makes. */
  readonly sessionsOf: (server: Pick<ServerConnection, "convexUrl" | "mediaUrl">) => SessionStore;
  /**
   * Forgets the session and all that was picked, as when the person signs out or leaves the server.
   * Nothing is sent as them from then on. It never fails, so that it keeps nobody signed in: the
   * sender deletes what it can't now at its next chance, and the next sign-in replaces a session
   * that the keychain won't forget.
   */
  readonly forget: () => Promise<void>;
  /** What `forget` loses now, as a sentence for the question before it; null when it loses nothing. */
  readonly loss: () => Promise<string | null>;
  /** Ends the session here. What was picked waits for the same person. It never fails either. */
  readonly letGo: () => Promise<void>;
  /** Calls `listener` whenever the sender told something, until the returned function runs. */
  readonly subscribe: (listener: () => void) => () => void;
  /**
   * How the uploads go in the session with this ID. That is nothing until the sender told of that one:
   * what it told of another is its person's own, and may come long after they left.
   */
  readonly progressIn: (session: string) => PhoneProgress;
}

const NOTHING: PhoneProgress = {
  total: 0,
  uploaded: 0,
  had: 0,
  restored: 0,
  failed: 0,
  again: 0,
  waiting: 0,
  share: 0,
  going: false,
  away: false,
  left: [],
  failures: [],
};

/** Opens `sender` for the app, whose sessions go into the keychain group `own`. */
export const openPhone = (sender: PhotoSender, { own }: Pick<KeychainGroups, "own">): Phone => {
  const listeners = new Set<() => void>();
  let latest: ToldProgress | null = null;
  let following: { readonly remove: () => void } | null = null;
  /** The sessions that are being left. The next one is read and saved only after that. */
  let leaving: Promise<void> = Promise.resolve();

  const leave = (end: () => Promise<void>): Promise<void> => {
    leaving = leaving.then(end).catch(() => undefined);

    return leaving;
  };

  const hear = (told: ToldProgress): void => {
    if (latest !== null && told.nth < latest.nth) return;

    latest = told;

    for (const listener of listeners) listener();
  };

  const follow = async (): Promise<void> => {
    following = sender.addListener("onProgress", hear);

    try {
      hear(await sender.progress());
    } catch {
      // Its files can't be opened yet. Its next word counts.
    }
  };

  return {
    sessionsOf: ({ mediaUrl, convexUrl }) => ({
      getItem: async () => {
        await leaving;

        return sender.readSession(mediaUrl);
      },
      setItem: async (_key, session) => {
        await leaving;
        await sender.saveSession(mediaUrl, convexUrl, session, own);
      },
      removeItem: () => sender.letGoOfSession(),
      renew: (_key, held) => sender.renewSession(held),
    }),
    forget: () => leave(() => sender.forget()),
    loss: async () => {
      await leaving;

      try {
        return lossOf((await sender.progress()).progress);
      } catch {
        // Its files can't be opened, so nobody knows how many wait.
        return "Photos still waiting won’t be uploaded.";
      }
    },
    letGo: () => leave(() => sender.letGoOfSession()),
    subscribe: (listener) => {
      listeners.add(listener);

      if (following === null) void follow();

      return () => {
        listeners.delete(listener);

        if (listeners.size > 0) return;

        following?.remove();
        following = null;
      };
    },
    progressIn: (session) => (latest?.session === session ? latest.progress : NOTHING),
  };
};
