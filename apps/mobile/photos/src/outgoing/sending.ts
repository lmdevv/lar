import type { PictureFile } from "@lar-media/photos-core/tile";
import { afterLoss, firstTry, getOver } from "@lar-media/photos-core/tries";
import type { Help, Tries } from "@lar-media/photos-core/tries";

/** What a photo leaves the app for: the phone's own library, or another app. */
export type Purpose = "save" | "share";

/** A photo's own file, and the name it was put in with. */
interface NamedFile {
  readonly file: PictureFile;
  readonly name: string;
  readonly bytes: number;
}

/** A photo with its own files: a Live Photo has its clip too. */
export interface Parcel {
  readonly photo: NamedFile;
  readonly clip: NamedFile | null;
  readonly isVideo: boolean;
}

/** A parcel's files on the phone, each by its address there. */
export interface Packed {
  readonly photo: string;
  readonly clip: string | null;
  readonly isVideo: boolean;
}

/** A folder of one parcel's own. */
interface Room {
  /**
   * Gets a file into the folder, and answers its address there.
   *
   * @param onBytes - Hears how much of the answer has come, and how long it is. That may be the
   *   answer that there is no such file.
   */
  readonly load: (
    address: string,
    name: string,
    signal: AbortSignal,
    onBytes: (come: number, all: number) => void,
  ) => Promise<string>;
  /** Deletes the folder with all that is in it. Never throws. */
  readonly clear: () => void;
}

/** What the phone does with a photo. */
export interface Phone {
  /** Asks the person, the first time, whether the app may add photos. Answers whether it may. */
  readonly askToAdd: () => Promise<boolean>;
  readonly save: (packed: Packed) => Promise<void>;
  /**
   * Opens the share sheet with files, and settles once it is closed, or has to close as `signal`
   * says so. Rejects when it can't be opened.
   */
  readonly share: (files: ReadonlyArray<string>, signal: AbortSignal) => Promise<void>;
  /** Whether that much more fits on the phone. */
  readonly hasRoom: (bytes: number) => Promise<boolean>;
  readonly makeRoom: () => Room;
  /** Deletes the folders of all parcels, also those of an app that was killed. Never throws. */
  readonly clearAll: () => void;
}

/** Where the files come from. */
export interface Source extends Help {
  readonly addressOf: (file: PictureFile) => string | null;
}

/** What a photo did not go out for: its files, the phone that takes them, or room on the phone. */
type Obstacle = "files" | "phone" | "room";

/** How the photo on its way out is doing. */
export type Sending =
  | { readonly kind: "idle" }
  /** iOS may be asking the person whether the app may add photos. */
  | { readonly kind: "asking" }
  | { readonly kind: "loading"; readonly purpose: Purpose; readonly percent: number }
  /** The phone has all of it, and saves it or shows the share sheet. */
  | { readonly kind: "handing"; readonly purpose: Purpose }
  | { readonly kind: "saved" }
  /** The person does not let the app add photos. */
  | { readonly kind: "refused" }
  | {
      readonly kind: "failed";
      readonly purpose: Purpose;
      readonly parcel: Parcel;
      readonly obstacle: Obstacle;
    };

/** Sends photos out of the app, one at a time. */
export interface Sender {
  readonly subscribe: (onChange: () => void) => () => void;
  readonly getSnapshot: () => Sending;
  /** Sends one, unless another is still on its way, or it is to share a photo that is not seen. */
  readonly send: (purpose: Purpose, parcel: Parcel) => void;
  /** Ends what is on its way, and forgets how the last one went. */
  readonly stop: () => void;
  /**
   * Hears which photo the person sees now, null for none, and whether that moves, as the pages do
   * under a finger. The share sheet waits until it rests, or it would come over the next photo.
   *
   * A share is of the photo it was pressed on,
   * so it ends with that, and so does the offer to try it again. An open share sheet goes only once
   * no photo is seen. A save goes on.
   */
  readonly see: (photo: string | null, isMoving: boolean) => void;
  /** Hears that a photo is gone: what still has to load of it never comes. */
  readonly lose: (photo: string) => void;
  /** Ends it all with the person's session: nothing of a photo stays on the phone. */
  readonly end: () => void;
}

const IDLE: Sending = { kind: "idle" };

/** How long a share whose files are there waits at most for its photo to rest, in milliseconds. */
const REST_MS = 10_000;

const WHOLE = 100;

/** Whether iOS has the share sheet to show, or shows it. */
export const isInSheet = (sending: Sending): boolean =>
  sending.kind === "handing" && sending.purpose === "share";

/** Whether nothing is on its way, so another photo may go. */
export const isFree = ({ kind }: Sending): boolean =>
  kind !== "asking" && kind !== "loading" && kind !== "handing";

/** What was sent: for what, the id of its photo, and whether that is gone since. */
interface Sent {
  readonly purpose: Purpose;
  readonly photo: string;
  readonly isLost: boolean;
}

class Stopped extends Error {}

/** The phone has no room for the files. */
class Full extends Error {}

const endIfStopped = (signal: AbortSignal): void => {
  if (signal.aborted) throw new Stopped();
};

/** The files to share: a Live Photo is one photo to another app only with both of its own. */
const filesOf = ({ photo, clip }: Packed): ReadonlyArray<string> =>
  clip === null ? [photo] : [photo, clip];

/** In place of an address while there is no pass: it fails as one whose pass ended, and is renewed. */
const NO_PASS = "";

/** Goes on from a failed try until the next one is due, or none is left. */
const nextTry = (lost: Tries, source: Help, signal: AbortSignal): Promise<Tries> =>
  new Promise((resolve, reject) => {
    let leave: (() => void) | null = null;

    const stop = (): void => {
      leave?.();
      reject(new Stopped());
    };

    const goOn = (tries: Tries): void => {
      if (tries.state.kind === "loading" || tries.state.kind === "over") {
        signal.removeEventListener("abort", stop);
        resolve(tries);
      } else {
        leave = getOver(tries, source, goOn);
      }
    };

    signal.addEventListener("abort", stop);
    goOn(lost);
  });

/**
 * Sends photos to the phone's library and to other apps. Their files are on the phone for as long
 * as that takes: the folder they are in is deleted however it ends.
 */
export const makeSender = (phone: Phone, source: Source): Sender => {
  const listeners = new Set<() => void>();
  let now: Sending = IDLE;
  let going: AbortController | null = null;
  /** The photo the person sees. */
  let seen: string | null = null;
  /** Whether that moves. */
  let isMoving = false;
  /** Tells what waits for it to rest that it does. */
  let onRest: (() => void) | null = null;
  /** What is on its way or may be tried again. */
  let sent: Sent | null = null;

  const become = (next: Sending): void => {
    now = next;

    for (const listener of listeners) listener();
  };

  const help: Help = {
    whyFailed: async (address, signal) =>
      address === NO_PASS ? "refused" : source.whyFailed(address, signal),
    renewPass: source.renewPass,
  };

  /**
   * Loads a file as a picture is loaded: a few tries, with a new pass when the last one ended. One
   * that the phone has no room for is not tried again.
   *
   * @param last - How its tries went until now; null for none yet.
   */
  const load = async (
    named: NamedFile,
    room: Room,
    signal: AbortSignal,
    onBytes: (come: number) => void,
    last: Tries | null = null,
  ): Promise<string> => {
    endIfStopped(signal);

    const address = source.addressOf(named.file) ?? NO_PASS;
    const tries: Tries = last === null ? firstTry(address) : { ...last, address };

    try {
      if (address === NO_PASS) throw new Error("There is no pass for the file");

      return await room.load(address, named.name, signal, (come, all) => {
        // Only the file is as long as the file.
        if (all > 0 && all === named.bytes) onBytes(come);
      });
    } catch (error) {
      endIfStopped(signal);

      const hasRoom = await phone.hasRoom(named.bytes);

      endIfStopped(signal);

      if (!hasRoom) throw new Full();

      const next = await nextTry(afterLoss(tries, tries.attempt), help, signal);

      if (next.state.kind === "over") throw error;

      return load(named, room, signal, onBytes, next);
    }
  };

  const pack = async (
    { photo, clip, isVideo }: Parcel,
    purpose: Purpose,
    room: Room,
    signal: AbortSignal,
  ): Promise<Packed> => {
    const all = photo.bytes + (clip?.bytes ?? 0);
    let percent = 0;

    const onBytes = (before: number) => (come: number) => {
      const next = Math.floor(((before + come) / all) * WHOLE);

      if (next === percent || signal.aborted) return;

      percent = next;
      become({ kind: "loading", purpose, percent });
    };

    become({ kind: "loading", purpose, percent });

    return {
      photo: await load(photo, room, signal, onBytes(0)),
      clip: clip === null ? null : await load(clip, room, signal, onBytes(photo.bytes)),
      isVideo,
    };
  };

  /** Waits for the photo to rest, and answers whether it does: pages may never say so. */
  const untilRest = (signal: AbortSignal): Promise<boolean> =>
    new Promise((resolve) => {
      if (!isMoving) resolve(true);

      onRest = () => resolve(true);
      setTimeout(() => resolve(false), REST_MS);
      signal.addEventListener("abort", () => resolve(false));
    });

  /** Hands the files over, and answers how that went. */
  const hand = async (
    purpose: Purpose,
    parcel: Parcel,
    packed: Packed,
    signal: AbortSignal,
  ): Promise<Sending> => {
    try {
      if (purpose === "share") {
        await phone.share(filesOf(packed), signal);

        return IDLE;
      }

      await phone.save(packed);

      return { kind: "saved" };
    } catch {
      const bytes = parcel.photo.bytes + (parcel.clip?.bytes ?? 0);
      const isFull = purpose === "save" && !(await phone.hasRoom(bytes));

      return { kind: "failed", purpose, parcel, obstacle: isFull ? "room" : "phone" };
    }
  };

  const run = async (purpose: Purpose, parcel: Parcel, signal: AbortSignal): Promise<Sending> => {
    const isStopped = (): boolean => signal.aborted;

    if (purpose === "save") {
      become({ kind: "asking" });

      if (!(await phone.askToAdd())) return { kind: "refused" };
    }

    if (isStopped()) return IDLE;

    const room = phone.makeRoom();

    try {
      const packed = await pack(parcel, purpose, room, signal);
      const isAtRest = purpose === "save" || (await untilRest(signal));

      if (isStopped()) return IDLE;

      if (!isAtRest) return { kind: "failed", purpose, parcel, obstacle: "phone" };

      become({ kind: "handing", purpose });

      return await hand(purpose, parcel, packed, signal);
    } catch (error) {
      return {
        kind: "failed",
        purpose,
        parcel,
        obstacle: error instanceof Full ? "room" : "files",
      };
    } finally {
      room.clear();
    }
  };

  /** Whether what was sent is for nothing now: its photo is gone, or a share's is not seen. */
  const isLeft = (): boolean =>
    sent !== null && (sent.isLost || (sent.purpose === "share" && sent.photo !== seen));

  const go = async (purpose: Purpose, parcel: Parcel, { signal }: AbortController) => {
    let end: Sending = { kind: "failed", purpose, parcel, obstacle: "phone" };

    try {
      end = await run(purpose, parcel, signal);
    } catch {
      // Whatever the phone refuses, it ends here, so that another photo may go.
    }

    if (signal.aborted) return;

    going = null;

    // The person may have left the photo meanwhile, so there is nothing to offer.
    if (end.kind === "failed" && isLeft()) end = IDLE;

    if (end.kind !== "failed") sent = null;

    become(end);
  };

  const stop = (): void => {
    going?.abort();
    going = null;
    sent = null;
    become(IDLE);
  };

  const stopIfLeft = (): void => {
    if (!isLeft()) return;

    // The phone has all of it by then. A sheet came over its own photo, and the pages stand still
    // under it, so it goes only with the last photo.
    if (now.kind === "handing" && (now.purpose === "save" || seen !== null)) return;

    stop();
  };

  return {
    subscribe: (onChange) => {
      const listener = (): void => onChange();

      listeners.add(listener);

      return () => void listeners.delete(listener);
    },
    getSnapshot: () => now,
    send: (purpose, parcel) => {
      const photo = parcel.photo.file.photoId;

      if (going !== null || (purpose === "share" && photo !== seen)) return;

      going = new AbortController();
      sent = { purpose, photo, isLost: false };
      void go(purpose, parcel, going);
    },
    stop,
    see: (photo, moves) => {
      seen = photo;
      isMoving = moves;
      stopIfLeft();

      if (!moves) onRest?.();
    },
    lose: (photo) => {
      if (sent?.photo === photo) sent = { ...sent, isLost: true };

      stopIfLeft();
    },
    end: () => {
      stop();
      phone.clearAll();
    },
  };
};
