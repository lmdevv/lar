import type { FollowerState, FollowerWatch } from "@lar-media/contracts/follower";
import { PlayerCommand } from "@lar-media/contracts/follower-policy";
import { describe, expect, it } from "vitest";

import type { ConnectRequest } from "./connect-player";
import { ConnectTrail } from "./connect-trail";
import { JamTrail } from "./jam-trail";

/** How to call each of a trail's notes, as a decision would; the type asks for every one. */
type Notes<Trail, Note extends keyof Trail = keyof Trail> = {
  readonly [K in Note]: (trail: Trail) => void;
};

/**
 * What a trail is built on: its reports, clocks, and timer, which work until `fail` and then throw,
 * counting each throw. What a note reaches once they fail is what its guard must hold.
 */
const failingLater = () => {
  let failing = false;
  let thrown = 0;
  const due: Array<() => void> = [];

  const failed = (): never => {
    thrown += 1;
    throw new Error("The trail's reports and clocks fail");
  };

  return {
    fail: () => {
      failing = true;
    },
    thrown: () => thrown,
    due,
    reports: {
      report: (): void => {
        if (failing) failed();
      },
    },
    now: (): number => (failing ? failed() : 1_000),
    after: (_ms: number, callback: () => void): (() => void) => {
      if (failing) failed();
      due.push(callback);

      return () => undefined;
    },
  };
};

/** Request 7, a pause the Connect trail saw before its dependencies failed. */
const SEEN: ConnectRequest = { revision: 7, ask: { kind: "stop", at: 0 } };

const CONNECT_NOTES: Notes<ConnectTrail> = {
  seen: (trail) => {
    trail.seen({ revision: 8, ask: { kind: "stop", at: 0 } });
  },
  stale: (trail) => {
    trail.stale(SEEN.revision);
  },
  decided: (trail) => {
    trail.decided(SEEN.revision, "applied");
  },
  missed: (trail) => {
    trail.missed(SEEN.revision, () => true);
  },
  notLeading: (trail) => {
    trail.notLeading(SEEN.revision);
  },
  stopped: (trail) => {
    trail.stopped();
  },
  superseded: (trail) => {
    trail.superseded(SEEN.revision - 1, SEEN.revision);
  },
};

/** A Connect trail that saw `SEEN`, with every dependency failing from then on. */
const failingConnectTrail = () => {
  const built = failingLater();
  const trail = new ConnectTrail(built.reports, built.now, built.now);

  trail.seen(SEEN);
  built.fail();

  return { trail, thrown: built.thrown };
};

const JAM = "k57jam";

/** A follower state that follows as `follow` says. */
const standing = (follow: FollowerState["follow"]): FollowerState => ({
  clock: {
    status: "playing",
    positionAtAnchorMs: 0,
    anchorServerTime: 0,
    playbackRate: 1,
    revision: 1,
  },
  follow,
  offset: null,
  driftMs: null,
  holding: null,
});

const JAM_NOTES: Notes<JamTrail, Exclude<keyof JamTrail, "watchFor">> = {
  joined: (trail) => {
    trail.joined("k57other");
  },
  followed: (trail) => {
    trail.followed(JAM, standing("buffering"));
  },
  unavailable: (trail) => {
    trail.unavailable(JAM);
  },
  left: (trail) => {
    trail.left(JAM);
  },
  droppedClockSamples: (trail) => {
    trail.droppedClockSamples(2);
  },
  refusedMove: (trail) => {
    trail.refusedMove();
  },
};

const WATCH_NOTES: Notes<FollowerWatch> = {
  corrected: (watch) => {
    watch.corrected(400, [PlayerCommand.Seek({ positionMs: 0 })], 1, 120);
  },
  ignored: (watch) => {
    watch.ignored();
  },
};

/** A Jam trail that joined `JAM`, with every dependency failing from then on. */
const failingJamTrail = (before: (trail: JamTrail) => void = () => undefined) => {
  const built = failingLater();
  const trail = new JamTrail(built.reports, built);

  trail.joined(JAM);
  before(trail);
  built.fail();

  return { trail, thrown: built.thrown, due: built.due };
};

/**
 * Calls each of `notes` on a trail `failing` builds anew, and answers the notes that reached none
 * of its failing dependencies. Each call must return as if nothing failed.
 */
const notesReachingNothing = <Trail>(
  notes: Readonly<Record<string, (trail: Trail) => void>>,
  failing: () => { readonly trail: Trail; readonly thrown: () => number },
): ReadonlyArray<string> =>
  Object.entries(notes).flatMap(([name, note]) => {
    const { trail, thrown } = failing();

    expect(() => {
      note(trail);
    }, name).not.toThrow();

    return thrown() === 0 ? [name] : [];
  });

describe("a trail's notes", () => {
  it("lose whatever a Connect trail's work throws, for every note it has", () => {
    expect(new Set(Object.keys(failingConnectTrail().trail))).toStrictEqual(
      new Set(Object.keys(CONNECT_NOTES)),
    );
    // `stopped` only turns a flag back: nothing it does can throw.
    expect(notesReachingNothing(CONNECT_NOTES, failingConnectTrail)).toStrictEqual(["stopped"]);
  });

  it("lose whatever a Jam trail's work throws, for every note it and its watch have", () => {
    const watching = () => {
      const failing = failingJamTrail();

      return { trail: failing.trail.watchFor(JAM), thrown: failing.thrown };
    };

    expect(new Set(Object.keys(failingJamTrail().trail))).toStrictEqual(
      new Set(Object.keys(JAM_NOTES)),
    );
    expect(new Set(Object.keys(watching().trail))).toStrictEqual(new Set(Object.keys(WATCH_NOTES)));
    expect(notesReachingNothing(JAM_NOTES, failingJamTrail)).toStrictEqual([]);
    expect(notesReachingNothing(WATCH_NOTES, watching)).toStrictEqual([]);
  });

  it("lose whatever a Jam trail's buffering notice throws when it comes due", () => {
    const { due, thrown } = failingJamTrail((trail) => {
      trail.followed(JAM, standing("buffering"));
    });

    expect(due).toHaveLength(1);

    for (const notice of due) expect(notice).not.toThrow();

    expect(thrown()).toBe(1);
  });
});
