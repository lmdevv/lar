/** What opens a person's photos on the media server, and when it ends. */
export interface IssuedPass {
  readonly ticket: string;
  /** When the server stops taking it, in epoch milliseconds on its clock. */
  readonly expiresAt: number;
}

/** The client's pass: the newest ticket, asked for again before it ends. */
export interface PhotoPass {
  /** The ticket to put in addresses; null until the first one arrives. */
  readonly get: () => string | null;
  readonly subscribe: (onChange: () => void) => () => void;
  /**
   * Asks for a ticket now, as when the server refused the last one, and settles once it answered.
   * Callers at the same time share one request. A refusal keeps the last ticket.
   */
  readonly renew: () => Promise<void>;
  /**
   * Asks for the next ticket now if that was due already. Timers stand still while a device sleeps,
   * so a client calls it when a person is back.
   */
  readonly catchUp: () => void;
}

/** How long before a ticket ends the next one is asked for. */
const MARGIN_MS = 5 * 60_000;

/** The least time between two tickets, whatever this device's clock makes of when one ends. */
const LEAST_WAIT_MS = 60_000;

/** How long until the next try after the server gave no ticket. */
const RETRY_MS = 10_000;

/**
 * Keeps one pass while something is subscribed to it.
 *
 * @param ask - Runs `photos.images.pass`, whose ticket stays the same text for hours.
 */
export const photoPass = (ask: () => Promise<IssuedPass>): PhotoPass => {
  const listeners = new Set<() => void>();
  let ticket: string | null = null;
  let asking: Promise<void> | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** When the next ticket is asked for, on this device's clock. */
  let dueAt = Number.POSITIVE_INFINITY;

  const renewIn = (wait: number): void => {
    clearTimeout(timer);
    dueAt = Date.now() + wait;

    if (listeners.size > 0) timer = setTimeout(() => void renew(), wait);
  };

  const issue = async (): Promise<void> => {
    try {
      const pass = await ask();
      const changed = pass.ticket !== ticket;

      ticket = pass.ticket;
      renewIn(Math.max(LEAST_WAIT_MS, pass.expiresAt - Date.now() - MARGIN_MS));

      if (changed) for (const listener of listeners) listener();
    } catch {
      renewIn(RETRY_MS);
    } finally {
      asking = null;
    }
  };

  const renew = (): Promise<void> => {
    asking ??= issue();

    return asking;
  };

  return {
    get: () => ticket,
    subscribe: (onChange) => {
      const listener = (): void => onChange();

      listeners.add(listener);

      if (listeners.size === 1) void renew();

      return () => {
        listeners.delete(listener);

        if (listeners.size === 0) clearTimeout(timer);
      };
    },
    renew,
    catchUp: () => {
      if (listeners.size > 0 && Date.now() >= dueAt) void renew();
    },
  };
};
