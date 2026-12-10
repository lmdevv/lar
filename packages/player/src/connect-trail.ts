/**
 * What a Connect device decided about each request, as lines for its device reports
 * (`device-reports.ts`). `ConnectPlayer` tells it each decision as it makes it; nothing here is
 * read back by a decision. It remembers when the device first saw each request, how late the
 * request was then, and which requests it already told of, so each request gets one line for what
 * finally happened to it, besides one for a tab that saw it while another tab spoke for the
 * device.
 */
import {
  type ConnectOutcome,
  DeviceObservation,
  MAX_DEVICE_SPAN_MS,
} from "@lar-media/contracts/diagnostics";

import type { ConnectRequest } from "./connect-player";
import { type DeviceReports, tellDevice } from "./device-reports";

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
  /** Requests it told it saw while another tab spoke for the device. */
  readonly #notLeading = new Set<number>();

  /**
   * @param now - This device's clock, in milliseconds since the Unix epoch.
   * @param serverNow - The server's time now, or null until a report measured it.
   */
  constructor(reports: DeviceReports, now: () => number, serverNow: () => number | null) {
    this.#reports = reports;
    this.#now = now;
    this.#serverNow = serverNow;
  }

  /** Notes `request` as seen now; answers whether this device had not seen it before. */
  seen(request: ConnectRequest): boolean {
    const { revision, ask } = request;

    if (this.#open.has(revision) || this.#told.has(revision)) return false;
    const serverNow = this.#serverNow();

    this.#open.set(revision, {
      at: this.#now(),
      ask: ask.kind,
      lagMs: serverNow === null ? null : span(serverNow - ask.at, -MAX_DEVICE_SPAN_MS),
    });
    trim(this.#open);

    return true;
  }

  /** Tells what finally happened to request `revision`, once. */
  decided(revision: number, outcome: ConnectOutcome): void {
    const seen = this.#open.get(revision);

    if (seen === undefined) return;
    this.#open.delete(revision);
    this.#told.add(revision);
    trim(this.#told);
    this.#tell(revision, seen, outcome);
  }

  /** Tells that request `revision` came while another tab spoke for the device, once. */
  notLeading(revision: number): void {
    const seen = this.#open.get(revision);

    if (seen === undefined || this.#notLeading.has(revision)) return;
    this.#notLeading.add(revision);
    trim(this.#notLeading);
    this.#tell(revision, seen, "not-leading");
  }

  /**
   * Tells that a tap here made moot every request seen after `applied`, up to `seen`, and how many
   * of them this device saw.
   */
  superseded(applied: number, seen: number): void {
    if (seen <= applied) return;
    const moot = [...this.#open.keys()].filter((revision) => revision > applied);

    for (const revision of moot) {
      this.#open.delete(revision);
      this.#told.add(revision);
      trim(this.#told);
    }

    this.#report(() =>
      DeviceObservation.cases.ConnectSuperseded.make({
        requests: Math.max(1, moot.length),
        revision: seen,
      }),
    );
  }

  #tell(revision: number, seen: Seen, outcome: ConnectOutcome): void {
    this.#report(() =>
      DeviceObservation.cases.ConnectRequest.make({
        revision,
        ask: seen.ask,
        outcome,
        lagMs: seen.lagMs,
        heldMs: span(this.#now() - seen.at, 0),
      }),
    );
  }

  #report(build: () => DeviceObservation): void {
    tellDevice(this.#reports, build);
  }
}
