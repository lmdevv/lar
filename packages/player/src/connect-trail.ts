/**
 * What a Connect device decided about each request, as lines for its device reports
 * (`device-reports.ts`). `ConnectPlayer` tells it each decision as it makes it; nothing here is
 * read back by a decision. Every public note is a `tap`: it returns nothing, and whatever it
 * throws is lost, so no edit here can change, delay, or stop a decision. It remembers when the
 * device first saw each request, how late the request was then, and which requests it already
 * told of, so each request gets one line for what finally happened to it. A tab that sees requests
 * while another tab speaks for the device tells only the first of them, once each time it stops
 * speaking: the tab that speaks tells what it did with every one.
 */
import {
  type ConnectOutcome,
  DeviceObservation,
  MAX_DEVICE_SPAN_MS,
} from "@lar-media/contracts/diagnostics";

import type { ConnectRequest } from "./connect-player";
import { type DeviceReports, tap } from "./device-reports";

/** Requests remembered at most, in each of the trail's sets; the oldest goes first. */
const REMEMBERED = 64;

interface Seen {
  /** When this device first saw it, on its own clock. */
  readonly at: number;
  readonly ask: ConnectRequest["ask"]["kind"];
  /** How late it reached this device, in server time; null before the server's clock is measured. */
  readonly lagMs: number | null;
}

const span = (ms: number, minimum: number): number =>
  Math.min(MAX_DEVICE_SPAN_MS, Math.max(minimum, Math.round(ms)));

/** Lets go of the oldest of `values` past `REMEMBERED`. */
const trim = (values: Map<number, Seen> | Set<number>): void => {
  const oldest = values.keys().next();

  if (values.size > REMEMBERED && oldest.done !== true) values.delete(oldest.value);
};

/** Tells a device's reports what it did with each Connect request. Never throws. */
export class ConnectTrail {
  readonly #reports: DeviceReports;
  readonly #now: () => number;
  readonly #serverNow: () => number | null;
  /** Requests seen whose outcome this device has not told yet. */
  readonly #open = new Map<number, Seen>();
  /** Requests whose outcome it told. */
  readonly #told = new Set<number>();
  /** The request the latest `seen` found new, which `stale` tells of; null for none. */
  #fresh: number | null = null;
  /** Whether it told of a request seen while another tab spoke, since this tab last stopped. */
  #toldNotLeading = false;

  /**
   * @param now - This device's clock, in milliseconds since the Unix epoch.
   * @param serverNow - The server's time now, or null until a report measured it.
   */
  constructor(reports: DeviceReports, now: () => number, serverNow: () => number | null) {
    this.#reports = reports;
    this.#now = now;
    this.#serverNow = serverNow;
  }

  /** Notes `request` as seen now, unless this device saw it before. */
  readonly seen = tap((request: ConnectRequest): void => {
    const { revision, ask } = request;

    this.#fresh = null;

    if (this.#open.has(revision) || this.#told.has(revision)) return;
    const serverNow = this.#serverNow();

    this.#open.set(revision, {
      at: this.#now(),
      ask: ask.kind,
      lagMs: serverNow === null ? null : span(serverNow - ask.at, -MAX_DEVICE_SPAN_MS),
    });
    trim(this.#open);
    this.#fresh = revision;
  });

  /**
   * Tells that request `revision` came after a newer one was handled, when the latest `seen` found
   * it new: a request shown again while its own load starts is not stale.
   */
  readonly stale = tap((revision: number): void => {
    if (this.#fresh === revision) this.#decide(revision, "stale");
  });

  /** Tells what finally happened to request `revision`, once. */
  readonly decided = tap((revision: number, outcome: ConnectOutcome): void => {
    this.#decide(revision, outcome);
  });

  /**
   * Tells that request `revision` named a song that does not play here, once; `idle` answers
   * whether nothing plays.
   */
  readonly missed = tap((revision: number, idle: () => boolean): void => {
    this.#decide(revision, idle() ? "nothing-playing" : "other-song");
  });

  /**
   * Tells that request `revision` came while another tab spoke for the device, when it is the
   * first such request since this tab last stopped speaking.
   */
  readonly notLeading = tap((revision: number): void => {
    const seen = this.#open.get(revision);

    if (seen === undefined || this.#toldNotLeading) return;
    this.#toldNotLeading = true;
    this.#tell(revision, seen, "not-leading");
  });

  /** This tab stopped speaking for the device, so `notLeading` tells its next request. */
  readonly stopped = tap((): void => {
    this.#toldNotLeading = false;
  });

  /**
   * Tells that a tap here made moot every request seen after `applied`, up to `seen`, and how many
   * of them this device saw.
   */
  readonly superseded = tap((applied: number, seen: number): void => {
    if (seen <= applied) return;
    const moot = [...this.#open.keys()].filter((revision) => revision > applied);

    for (const revision of moot) {
      this.#open.delete(revision);
      this.#told.add(revision);
      trim(this.#told);
    }

    this.#reports.report(
      DeviceObservation.cases.ConnectSuperseded.make({
        requests: Math.max(1, moot.length),
        revision: seen,
      }),
    );
  });

  #decide(revision: number, outcome: ConnectOutcome): void {
    const seen = this.#open.get(revision);

    if (seen === undefined) return;
    this.#open.delete(revision);
    this.#told.add(revision);
    trim(this.#told);
    this.#tell(revision, seen, outcome);
  }

  #tell(revision: number, seen: Seen, outcome: ConnectOutcome): void {
    this.#reports.report(
      DeviceObservation.cases.ConnectRequest.make({
        revision,
        ask: seen.ask,
        outcome,
        lagMs: seen.lagMs,
        heldMs: span(this.#now() - seen.at, 0),
      }),
    );
  }
}
