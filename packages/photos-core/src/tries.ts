/**
 * Why a picture's address gave none: the pass ended, the server offers no such file any more, the
 * file can't be drawn, the server can't answer now, or nothing came for too long.
 */
export type PictureFailure = "refused" | "gone" | "unreadable" | "unavailable" | "stalled";

/** How the loading of one address goes. */
export interface Tries {
  readonly address: string;
  /** Goes up each time the address is to be loaded again. */
  readonly attempt: number;
  /** How many tries failed since something last gave a reason to start over. */
  readonly failed: number;
  /**
   * `lost` is one that just failed, nobody knows why. `waiting` has its next try in `wait`
   * milliseconds, and `over` has had its tries.
   */
  readonly state:
    | { readonly kind: "loading" }
    | { readonly kind: "lost" }
    | { readonly kind: "waiting"; readonly wait: number }
    | { readonly kind: "over"; readonly why: PictureFailure };
}

const LOADING = { kind: "loading" } as const;

/** An address before anything went wrong with it. */
export const firstTry = (address: string): Tries => ({
  address,
  attempt: 0,
  failed: 0,
  state: LOADING,
});

/**
 * How long each new try waits in milliseconds, by why the last one failed. A file has as many new
 * tries as there are waits. A broken answer looks like a file that can't be drawn, and a missing
 * file can be on its way.
 */
const WAITS: Readonly<Record<PictureFailure, ReadonlyArray<number>>> = {
  refused: [1000, 4000, 16_000],
  gone: [2000, 8000, 32_000],
  unreadable: [1000, 4000],
  unavailable: [1000, 2000, 4000, 8000, 16_000, 32_000],
  stalled: [0, 0, 0],
};

/** How long nothing may come of a first try; each later one has twice as long, to a limit. */
const PATIENCE_MS = 30_000;

const MOST_PATIENCE_MS = 120_000;

/** How long nothing may come of this try, in milliseconds, before it counts as stalled. */
export const patienceFor = ({ failed }: Tries): number =>
  Math.min(MOST_PATIENCE_MS, PATIENCE_MS * 2 ** failed);

/** Whether what happens to a request of `attempt` is still of these tries. */
const isOn = ({ attempt, state }: Tries, of: number): boolean =>
  state.kind === "loading" && attempt === of;

/** After the request of `attempt` failed, nobody knows yet why. */
export const afterLoss = (tries: Tries, attempt: number): Tries =>
  isOn(tries, attempt) ? { ...tries, state: { kind: "lost" } } : tries;

/** After a try that failed for `why`: another one later, or none any more. */
const afterFailure = (tries: Tries, why: PictureFailure): Tries => {
  const wait = WAITS[why][tries.failed];

  return {
    ...tries,
    failed: tries.failed + 1,
    state: wait === undefined ? { kind: "over", why } : { kind: "waiting", wait },
  };
};

/** After nothing came of the request of `attempt` for too long. */
export const afterStall = (tries: Tries, attempt: number): Tries =>
  isOn(tries, attempt) ? afterFailure(tries, "stalled") : tries;

const nextTry = (tries: Tries): Tries => ({
  ...tries,
  attempt: tries.attempt + 1,
  state: LOADING,
});

/**
 * Gives the address all its tries again, since something changed that can help. What is on its way
 * may still come, so that goes on, as the first of them.
 */
export const startOver = (tries: Tries): Tries => {
  if (tries.state.kind !== "loading") return { ...nextTry(tries), failed: 0 };

  return tries.failed === 0 ? tries : { ...tries, failed: 0 };
};

/** What {@link getOver} asks of the client. */
export interface Help {
  /** Finds out why the address failed, until `signal` says that nobody asks any more. */
  readonly whyFailed: (address: string, signal: AbortSignal) => Promise<PictureFailure>;
  /** Gets a new pass, which changes every address when the last one ended. */
  readonly renewPass: () => Promise<void>;
}

/**
 * Goes on from an address that failed: finds out why, with a new pass for one that ended, and waits
 * for its next try. So every address is asked for a few times, and then only once there is a reason
 * to {@link startOver}.
 *
 * @param settle - Hears how the loading goes on.
 * @returns What ends it, as when the picture leaves the screen or starts over.
 */
export const getOver = (
  tries: Tries,
  { whyFailed, renewPass }: Help,
  settle: (next: Tries) => void,
): (() => void) => {
  const { address, state } = tries;
  const leaving = new AbortController();
  const { signal } = leaving;

  const find = async (): Promise<void> => {
    const why = await whyFailed(address, signal);

    if (why === "refused" && !signal.aborted) await renewPass();

    if (!signal.aborted) settle(afterFailure(tries, why));
  };

  if (state.kind === "lost") void find();

  const timer =
    state.kind === "waiting" ? setTimeout(() => settle(nextTry(tries)), state.wait) : undefined;

  return () => {
    clearTimeout(timer);
    leaving.abort();
  };
};
