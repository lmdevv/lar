import { type ClientDiagnosticsRequest, PlayerObservation } from "@lar-media/contracts/diagnostics";
import { describe, expect, it } from "vitest";

import { flushOnPageHide } from "./browser-reports";
import { makePlaybackReporter, type ReportedPlayback } from "./playback-reports";

const PLAYBACK: ReportedPlayback = {
  streamUrl: "https://media.test/media/music/stream/track1?ticket=t1&p=original",
  playbackId: "p1",
  startId: "p1",
};

const stall = (positionSeconds: number): PlayerObservation =>
  PlayerObservation.cases.BufferingStarted.make({ positionSeconds });

/** Whether a tab shows, which the test changes. */
interface Visibility {
  visibilityState: DocumentVisibilityState;
}

/** A tab's `window` and `document`, which the test hides, shows, and closes. */
const tab = () => {
  const window = new EventTarget();
  const visibility: Visibility = { visibilityState: "visible" };

  const document = Object.assign(new EventTarget(), visibility);

  const show = (state: DocumentVisibilityState): void => {
    document.visibilityState = state;
    document.dispatchEvent(new Event("visibilitychange"));
  };

  return {
    page: { window, document },
    show,
    close: () => window.dispatchEvent(new Event("pagehide")),
  };
};

describe("browser reports", () => {
  it("send what is queued once as the tab is hidden, and nothing for an empty queue", () => {
    const sent: Array<ClientDiagnosticsRequest> = [];

    const reports = makePlaybackReporter({
      platform: "web",
      now: () => 0,
      send: async (_base, request) => {
        sent.push(request);
      },
      // The timer never runs: only the page's events send.
      schedule: () => () => undefined,
    });

    const { page, show, close } = tab();

    flushOnPageHide(reports, page);

    // Hidden with nothing queued sends nothing.
    show("hidden");
    show("visible");
    expect(sent).toHaveLength(0);

    reports.report(PLAYBACK, stall(1));
    show("hidden");
    expect(sent.map((request) => request.events.length)).toStrictEqual([1]);

    // The tab that closes after it was hidden sends nothing twice.
    close();
    expect(sent).toHaveLength(1);

    // Shown again, a new event goes out on the next hide.
    show("visible");
    reports.report(PLAYBACK, stall(2));
    show("hidden");
    close();
    expect(sent.map((request) => request.events.length)).toStrictEqual([1, 1]);
  });
});
