import type { Hash } from "./hasher";
import type { PickedFiles } from "./pick";
import type { Send, Sent } from "./sender";
import type { Trouble } from "./trouble";

/** How many files there are of a kind, and the names of the first {@link NAMES_MAX}. */
export interface Named {
  readonly count: number;
  readonly names: ReadonlyArray<string>;
}

/** The files that were not uploaded for one reason. */
interface Failure extends Named {
  readonly why: string;
  /** Whether trying them again can help. */
  readonly again: boolean;
}

/** How the uploads go. Each of the `total` files is waiting, being sent, or in one of the counts. */
export interface Progress {
  readonly total: number;
  readonly uploaded: number;
  /** Files the vault had already. */
  readonly had: number;
  /** Files whose photo was in the trash, and is out of it. */
  readonly restored: number;
  /** Files the person stopped before they were through; null when nothing was stopped. */
  readonly stopped: number | null;
  /** Files that were not uploaded, until they are tried again. */
  readonly failed: number;
  /** The files that failed, by the reason. */
  readonly failures: ReadonlyArray<Failure>;
  /** Files of a kind that Lar does not take, which are not among the `total`. */
  readonly leftOut: Named;
  /**
   * The share of the files that is through, from 0 to 1, with the sent part of those in hand. What
   * the person stopped is no part of it.
   */
  readonly share: number;
  /** Whether files are looked for, waiting, or being sent. */
  readonly going: boolean;
  /** Whether what was dropped is still looked through. */
  readonly looking: boolean;
  /** Whether the server is out of reach. The files go on once it is back. */
  readonly away: boolean;
}

/** Finds what is to be uploaded, for as long as `signal` lets it. */
type Look = (signal: AbortSignal) => Iterable<PickedFiles> | AsyncIterable<PickedFiles>;

/** One session's uploads, for as long as the page is open. */
export interface Uploads {
  readonly subscribe: (listener: () => void) => () => void;
  /** How the uploads go; null when there is nothing to say. */
  readonly getSnapshot: () => Progress | null;
  /**
   * Adds files as `look` finds them, until its signal says that nobody wants more. When none go it
   * begins a new count, in which only the files that failed stay.
   */
  readonly add: (look: Look) => void;
  /** Tries again each file that failed and may go through now, after those that wait. */
  readonly tryAgain: () => void;
  /**
   * Ends what goes and what is looked through, and gives up at the server what it has of files that
   * are not whole there.
   */
  readonly stop: () => void;
  /** Forgets what is over. Does nothing while files go. */
  readonly clear: () => void;
}

/** What the uploads need done. */
interface Work {
  readonly hash: Hash;
  readonly send: Send;
  readonly troubleOf: (cause: unknown) => Trouble;
}

/**
 * How many files are hashed and sent at once. Over a network four send photos about as fast as six,
 * which would take every connection a browser opens to the server and leave none for its pictures.
 */
export const AT_ONCE = 4;

/** The most names kept of the files that failed for one reason, or that were left out. */
const NAMES_MAX = 50;

/**
 * How many files are passed over at a time, as once the disk is full. Asking a browser for a file's
 * size can take it a fifth of a millisecond, and the page draws between two such rounds.
 */
const PASSED_AT_ONCE = 50;

const UNOPENED = { why: "This can't be opened.", again: false };

const NONE: Named = { count: 0, names: [] };

/** What files came to since the count began. Those that failed are kept by the reason. */
interface Counts {
  uploaded: number;
  had: number;
  restored: number;
  stopped: number | null;
  leftOut: Named;
}

const fresh = (): Counts => ({
  uploaded: 0,
  had: 0,
  restored: 0,
  stopped: null,
  leftOut: NONE,
});

/** A file in hand: the share of it that the server has, and what is known of the way there. */
interface InHand {
  share: number;
  server: "away" | "reached" | "unknown";
}

/** The files that failed for one reason. */
interface Failed {
  readonly why: string;
  readonly again: boolean;
  /** The files to try again, if that can help. */
  readonly files: Array<File>;
  named: Named;
}

const withNames = ({ count, names }: Named, more: ReadonlyArray<string>): Named => ({
  count: count + more.length,
  names: names.length < NAMES_MAX ? [...names, ...more.slice(0, NAMES_MAX - names.length)] : names,
});

const nameOf = ({ name }: File): string => name;

const outcomeOf = ({ had, restored }: Sent): "had" | "restored" | "uploaded" =>
  restored ? "restored" : had ? "had" : "uploaded";

/** Uploads files into the person's vault, a few at a time, in the order they were added. */
export const openUploads = ({ hash, send, troubleOf }: Work): Uploads => {
  const listeners = new Set<() => void>();
  let snapshot: Progress | null = null;
  let counts = fresh();

  /** The files that wait are those from `next` on. */
  let queue: Array<File> = [];
  let next = 0;
  const inHand = new Set<InHand>();
  const failed = new Map<string, Failed>();
  /** How many drops are still looked through. */
  let looking = 0;
  /**
   * Why files of `from` bytes or more are passed over, which is each file from 0 on: they would only
   * meet the same. It holds for files found later too, until files are tried again or a count begins.
   */
  let refusal: { readonly from: number; readonly trouble: Trouble } | null = null;
  /** The next round of passing files over. */
  let round: ReturnType<typeof setTimeout> | undefined;
  let stopping = new AbortController();

  /**
   * What is being sent, by its hash, until it is over. The server has one upload for the same bytes,
   * so a second file waits for the first, and one added after a stop until that is given up.
   */
  const sending = new Map<string, Promise<void>>();

  const left = (): number => queue.length - next + inHand.size;

  const isGoing = (): boolean => looking > 0 || left() > 0;

  const failures = (): ReadonlyArray<Failure> =>
    [...failed.values()].map(({ why, again, named: { count, names } }) => ({
      why,
      again,
      count,
      names,
    }));

  const publish = (now: Progress | null): void => {
    snapshot = now;

    for (const listener of listeners) listener();
  };

  /** Works out how the uploads go now, and publishes it. */
  const update = (): void => {
    const ways = new Set([...inHand].map(({ server }) => server));
    const reasons = failures();
    const failedCount = reasons.reduce((sum, { count }) => sum + count, 0);
    const over = counts.uploaded + counts.had + counts.restored + failedCount;
    const wanted = over + left();
    let through = over;

    for (const { share } of inHand) through += share;

    publish({
      ...counts,
      total: wanted + (counts.stopped ?? 0),
      failed: failedCount,
      failures: reasons,
      share: wanted === 0 ? 0 : through / wanted,
      going: isGoing(),
      looking: looking > 0,
      away: ways.has("away") && !ways.has("reached"),
    });
  };

  const alone = async <A>(sha256: string, act: () => Promise<A>): Promise<A> => {
    const before = sending.get(sha256);

    if (before !== undefined) {
      await before;

      return alone(sha256, act);
    }

    const over = Promise.withResolvers<void>();

    sending.set(sha256, over.promise);

    try {
      return await act();
    } finally {
      sending.delete(sha256);
      over.resolve();
    }
  };

  /** Counts files that failed, or the `names` of what did not open, and keeps what may go again. */
  const fail = (
    { why, again }: Pick<Trouble, "again" | "why">,
    files: ReadonlyArray<File>,
    names: ReadonlyArray<string> = files.map(nameOf),
  ): void => {
    if (names.length === 0) return;

    const key = `${String(again)} ${why}`;
    const same = failed.get(key) ?? { why, again, files: [], named: NONE };

    for (const file of again ? files : []) same.files.push(file);

    same.named = withNames(same.named, names);
    failed.set(key, same);
  };

  const emptyQueue = (): void => {
    clearTimeout(round);
    round = undefined;
    queue = [];
    next = 0;
  };

  const settle = (file: File, end: Sent | Trouble): void => {
    if ("had" in end) {
      counts[outcomeOf(end)] += 1;

      return;
    }

    fail(end, [file]);

    if (end.meets === "none") return;

    const from = end.meets === "all" ? 0 : file.size;

    if (from < (refusal?.from ?? Infinity)) refusal = { from, trouble: end };
  };

  const upload = async (file: File, state: InHand): Promise<void> => {
    const { signal } = stopping;

    const heard = (server: InHand["server"], share: number): void => {
      if (signal.aborted) return;

      state.server = server;
      state.share = share;
      update();
    };

    const sendIt = async (sha256: string): Promise<Sent> => {
      signal.throwIfAborted();

      return send(file, sha256, {
        signal,
        onSent: (bytes) => heard("reached", bytes / file.size),
        onAway: () => heard("away", state.share),
      });
    };

    let end: Sent | Trouble;

    try {
      const sha256 = await hash(file, signal);

      end = await alone(sha256, () => sendIt(sha256));
    } catch (cause) {
      end = troubleOf(cause);
    }

    // `stop` has counted it.
    if (signal.aborted) return;

    inHand.delete(state);
    settle(file, end);
    goOn();
    update();
  };

  /** Takes the files that wait in hand, as many as may be, and passes over what is refused. */
  const goOn = (): void => {
    let passed = 0;

    while (round === undefined && inHand.size < AT_ONCE) {
      const file = queue[next];

      if (file === undefined) {
        emptyQueue();

        return;
      }

      if (passed === PASSED_AT_ONCE) {
        round = setTimeout(() => {
          round = undefined;
          goOn();
          update();
        }, 0);

        return;
      }

      next += 1;

      if (refusal !== null && file.size >= refusal.from) {
        passed += 1;
        fail(refusal.trouble, [file]);
      } else {
        const state: InHand = { share: 0, server: "unknown" };

        inHand.add(state);
        void upload(file, state);
      }
    }
  };

  const addAll = async (look: Look): Promise<void> => {
    const { signal } = stopping;

    try {
      for await (const { files, leftOut, unopened } of look(signal)) {
        if (signal.aborted) return;

        for (const file of files) queue.push(file);

        fail(UNOPENED, [], unopened);
        counts.leftOut = withNames(counts.leftOut, leftOut);
        goOn();
        update();
      }
    } finally {
      if (!signal.aborted) {
        looking -= 1;
        update();
      }
    }
  };

  return {
    subscribe: (listener) => {
      listeners.add(listener);

      return () => void listeners.delete(listener);
    },
    getSnapshot: () => snapshot,
    add: (look) => {
      if (!isGoing()) {
        refusal = null;
        counts = fresh();
      }

      looking += 1;
      update();
      void addAll(look);
    },
    tryAgain: () => {
      refusal = null;

      for (const [key, { again, files }] of failed) {
        if (!again) continue;

        for (const file of files) queue.push(file);

        failed.delete(key);
      }

      goOn();
      update();
    },
    stop: () => {
      if (!isGoing()) return;

      stopping.abort();
      stopping = new AbortController();
      counts.stopped = (counts.stopped ?? 0) + left();
      looking = 0;
      emptyQueue();
      inHand.clear();
      update();
    },
    clear: () => {
      if (isGoing()) return;

      failed.clear();
      publish(null);
    },
  };
};
