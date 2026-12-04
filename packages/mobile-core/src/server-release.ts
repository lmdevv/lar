/**
 * Which Lar release the connected server runs beside this app's, and which side to update when
 * they disagree. The owner updates the server first, so an app is often older than its server:
 * the advice says so on connect, and the unreadable line tells an answer the app can't read apart
 * from a bug.
 */
import { minorOf, Release, updateAfterUnreadable, updateFor } from "@lar-media/contracts/release";
import type { Update } from "@lar-media/contracts/release";
import type { ProtocolError } from "@lar-media/sdk/effect";
import { Option, Schema } from "effect";
import { useSyncExternalStore } from "react";

import type { Keychain } from "./keychain";
import { keychainKey } from "./records";
import { readHealth } from "./server";
import type { Health } from "./server";

/** An answer this app couldn't read, as the SDK fails it. */
export type UnreadableAnswer = Pick<ProtocolError, "_tag">;

/** What the app runs on, as the update lines name it. */
export type DeviceFamily = "iPhone" | "iPad";

/** This build of an app, as the update lines compare and name it. */
export interface ThisApp {
  /**
   * The app's version, as its app.json gives it (`Constants.expoConfig?.version`). A value that
   * is not a release leaves the comparison unknown.
   */
  readonly version: string | undefined;
  readonly device: DeviceFamily;
}

/** What to tell a person whose app and server run releases that don't work together. */
export interface Advice {
  /** The side to update. */
  readonly update: Exclude<Update, "none">;
  /** What to do, such as "Update Lar on this iPhone": an alert's title. */
  readonly title: string;
  /** Why, naming the releases: an alert's message. */
  readonly line: string;
}

/** This app's release and the followed server's, and what to tell about them. */
export interface FollowedRelease {
  readonly app: Option.Option<Release>;
  /** The server's release from its latest readable health answer; none until one. */
  readonly server: Option.Option<Release>;
  /** Null while either release is unknown and while the two work together (`updateFor`). */
  readonly advice: Advice | null;
}

/** A server the app follows, and what it has read of the two releases. */
interface Followed {
  /** Which `followServer` call this is: a later call for the same server is another follow. */
  readonly follow: number;
  readonly mediaUrl: string;
  readonly app: Option.Option<Release>;
  readonly device: DeviceFamily;
  readonly server: Option.Option<Release>;
  /**
   * Reads the server's release again for an answer the app couldn't read. One read is out at a
   * time. An answer that arrives during a read gets one more read after it, since the read that is
   * out may have left before the server changed.
   */
  readonly readAgain: () => void;
}

const NOT_FOLLOWING: FollowedRelease = { app: Option.none(), server: Option.none(), advice: null };

/** The one server the app follows now, null while none. */
let followed: Followed | null = null;

/** What `useFollowedRelease` shows: the same object until `followed` changes. */
let shown: FollowedRelease = NOT_FOLLOWING;

const listeners = new Set<() => void>();

let follows = 0;

/** Answers this app couldn't read that have already asked for the release again. */
const reread = new WeakSet<UnreadableAnswer>();

const adviceFor = ({ app, server, device }: Followed): Advice | null => {
  if (Option.isNone(app) || Option.isNone(server)) return null;

  const update = updateFor(app.value, server.value);

  if (update === "none") return null;

  return update === "app"
    ? {
        update,
        title: `Update Lar on this ${device}`,
        line: `Your server runs Lar ${server.value}. This app is ${app.value}.`,
      }
    : {
        update,
        title: "Update Lar on your server",
        line: `It runs Lar ${server.value}. This app needs ${minorOf(app.value)}.`,
      };
};

const setFollowed = (next: Followed | null): void => {
  followed = next;
  shown =
    next === null ? NOT_FOLLOWING : { app: next.app, server: next.server, advice: adviceFor(next) };

  for (const listener of listeners) listener();
};

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);

  return () => {
    listeners.delete(listener);
  };
};

const readShown = (): FollowedRelease => shown;

/** This app's release and the followed server's, re-rendering as either changes. */
export const useFollowedRelease = (): FollowedRelease =>
  useSyncExternalStore(subscribe, readShown, readShown);

/**
 * The line for an answer this app couldn't read: update this app while the server runs a newer
 * release, update the server while it runs an older one, and null while they match, which means a
 * bug, while either release is unknown, and while the app follows no server. A screen that read
 * the server's release itself passes it as `seen`, and that release alone decides the line.
 */
export const unreadableLine = (seen: Option.Option<Release> = Option.none()): string | null => {
  if (followed === null) return null;

  const { app, device } = followed;
  const server = Option.isSome(seen) ? seen : followed.server;

  if (Option.isNone(app) || Option.isNone(server)) return null;

  const update = updateAfterUnreadable(app.value, server.value);

  if (update === "none") return null;

  return update === "app"
    ? `Update Lar on this ${device}. Its server runs a newer version.`
    : "Update Lar on your server. It runs an older version.";
};

/**
 * One followed server. `refresh` reads its health check again for its release, and resolves with
 * what it read, so a caller that also wants to know whether the server answers sends no second
 * request. `stop` lets go of it.
 */
export interface ServerFollow {
  readonly refresh: () => Promise<Option.Option<Health>>;
  readonly stop: () => void;
}

/**
 * Follows the server at `mediaUrl`, in place of any server followed before. Each `refresh` reads
 * its release from its health check. An answer applies only while this follow is the current one
 * and no later `refresh` has started; a server that doesn't answer keeps the release it last
 * named. `onReread`, when given, is called as each read made again after an unreadable answer
 * starts, and the function it returns hears what that read found.
 */
export const followServer = (
  mediaUrl: string,
  app: ThisApp,
  onReread?: () => (health: Option.Option<Health>) => void,
): ServerFollow => {
  let asked = 0;

  const mine: Followed = {
    follow: ++follows,
    mediaUrl,
    app: Schema.decodeUnknownOption(Release)(app.version),
    device: app.device,
    server: Option.none(),
    readAgain: () => {
      readAgain();
    },
  };

  setFollowed(mine);

  const refresh = async (): Promise<Option.Option<Health>> => {
    const ask = ++asked;
    const health = await readHealth(mediaUrl);

    if (ask !== asked || followed?.follow !== mine.follow || Option.isNone(health)) return health;

    const server = health.value.release;

    if (Option.getOrNull(server) !== Option.getOrNull(followed.server)) {
      setFollowed({ ...followed, server });
    }

    return health;
  };

  let out = false;
  let again = false;

  const readAgain = (): void => {
    if (out) {
      again = true;

      return;
    }

    const settled = (): void => {
      out = false;

      if (again && followed?.follow === mine.follow) readAgain();

      again = false;
    };

    out = true;
    const heard = onReread?.();

    const read = async (): Promise<void> => {
      const health = await refresh();

      heard?.(health);
    };

    void read().then(settled, settled);
  };

  const stop = (): void => {
    asked += 1;

    if (followed?.follow === mine.follow) setFollowed(null);
  };

  return { refresh, stop };
};

/**
 * Reads the followed server's release again after `unreadable`, an answer this app couldn't read:
 * the server may have been updated while the app stayed open. Each answer asks once, however often
 * its line is described, and the read belongs to whichever server the app follows now. A burst
 * of answers sends two requests at most: the one out, and one after the last answer arrived.
 */
export const rereadAfter = (unreadable: UnreadableAnswer): void => {
  if (followed === null || reread.has(unreadable)) return;

  reread.add(unreadable);
  followed.readAgain();
};

/** The two releases an app last told a person about on one server. */
const ToldJson = Schema.fromJsonString(Schema.Struct({ app: Release, server: Release }));

const toldKey = (mediaUrl: string): string => keychainKey("lar.release-told", mediaUrl);

/**
 * Calls `tell` with the advice for the server the app follows, now and whenever its releases
 * change, once for each pair of releases: the pair is kept in `own`, so a person who can't update
 * the other side hears about a release once, not on every launch. Returns its removal.
 */
export const tellAdvice = (own: Keychain, tell: (advice: Advice) => void): (() => void) => {
  const check = (): void => {
    const { app, server, advice } = shown;

    if (followed === null || advice === null || Option.isNone(app) || Option.isNone(server)) return;

    const key = toldKey(followed.mediaUrl);

    const told = Option.flatMap(Option.fromNullishOr(own.read(key)), (stored) =>
      Schema.decodeOption(ToldJson)(stored),
    );

    if (Option.exists(told, (pair) => pair.app === app.value && pair.server === server.value)) {
      return;
    }

    own.write(key, Schema.encodeSync(ToldJson)({ app: app.value, server: server.value }));
    tell(advice);
  };

  const stop = subscribe(check);

  check();

  return stop;
};
