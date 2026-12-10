import { PlayerObservation } from "@lar-media/contracts/diagnostics";
import { Predicate, Redacted } from "effect";
import { describe, expect, it, vi } from "vitest";

import type { SessionMode } from "./playback-controller";
import { REPORT_LIMITS } from "./playback-reports";
import {
  BASE,
  entry,
  mediaServer,
  queueOf,
  settle,
  setup,
  type SentBatch,
} from "./testing/controller-harness";

const one = entry("a", "1");

const two = entry("b", "2");

/** What the player reported, a line per batch: its ticket, the start it names, and its events. */
const linesOf = (batches: ReadonlyArray<SentBatch>) =>
  batches.map(({ request }) => ({
    ticket: Redacted.value(request.token),
    startId: request.startId ?? null,
    events: request.events.map((event) => event.observation),
  }));

const { Attached, BufferingEnded, BufferingStarted, PlayerError, Recovery, StartupEnded } =
  PlayerObservation.cases;

const { TicketRenewal, Unplayable } = PlayerObservation.cases;

/** Every event the player reported, in order, whatever batch carried it. */
const eventsOf = (batches: ReadonlyArray<SentBatch>) =>
  linesOf(batches).flatMap((line) => line.events);

/** A group session whose song stands at its start, playing or paused as `state.playing` says. */
const jamAt = (state: { playing: boolean }): SessionMode => ({
  startAt: () => ({ positionMs: 0, playing: state.playing }),
  controls: {
    play: () => {},
    pause: () => {},
    next: () => {},
    previous: () => {},
    seekTo: () => {},
  },
});

/** A player whose song `a` played 5 s, its reports so far sent. */
const heard = async () => {
  const run = setup({ playCurrent: "1" });

  await run.controller.playTracks(["a", "b"], 0);
  run.controller.sync(queueOf([one, two], "1"));
  await settle();
  run.listen(5000);
  run.flushReports();

  return run;
};

/** The events reported after the first `before` batches. */
const eventsAfter = (batches: ReadonlyArray<SentBatch>, before: number) =>
  eventsOf(batches.slice(before));

describe("the player's reports of a start of a song", () => {
  it("time the startup from the listener's ask to the first sound, the ticket's wait within it", async () => {
    const run = setup({ playCurrent: "1" });

    run.gates.start.holding = true;
    const asked = run.controller.playTracks(["a", "b"], 0);
    await settle();
    run.clock.monotonic += 300;
    run.gates.start.release("a");
    await asked;
    run.controller.sync(queueOf([one, two], "1"));
    await settle();

    expect(run.controller.getSnapshot().engineStatus).toBe("playing");
    expect(linesOf(run.flushReports())).toStrictEqual([
      {
        ticket: "t1",
        startId: null,
        events: [
          Attached.make({ mode: "direct", engine: "html-audio" }),
          StartupEnded.make({
            positionSeconds: 0,
            durationMs: 300,
            endedBy: "playing",
            stages: { negotiatedMs: 300 },
          }),
        ],
      },
    ]);
    expect(run.reported.map(({ mediaBaseUrl }) => mediaBaseUrl)).toStrictEqual([BASE]);
  });

  it("report a stall after the song played, with how long it lasted", async () => {
    const run = setup({ playCurrent: "1" });

    await run.controller.playTracks(["a"], 0);
    run.controller.sync(queueOf([one], "1"));
    await settle();
    run.listen(5000);
    run.flushReports();

    run.engine().emit({ type: "waiting" });
    run.clock.monotonic += 1200;
    run.engine().emit({ type: "playing" });

    expect(linesOf(run.flushReports()).at(-1)).toStrictEqual({
      ticket: "t1",
      startId: null,
      events: [
        BufferingStarted.make({ positionSeconds: 5 }),
        BufferingEnded.make({ positionSeconds: 5, durationMs: 1200, endedBy: "playing" }),
      ],
    });
  });

  it("report no stall for a pause and a resume of a song that played", async () => {
    const run = setup({ playCurrent: "1" });

    await run.controller.playTracks(["a"], 0);
    run.controller.sync(queueOf([one], "1"));
    await settle();
    run.listen(5000);
    const before = run.flushReports().length;

    await run.controller.togglePlay();
    await settle();
    run.clock.monotonic += 4000;
    await run.controller.togglePlay();
    await settle();

    expect(run.controller.getSnapshot().engineStatus).toBe("playing");
    expect(linesOf(run.flushReports().slice(before)).flatMap((line) => line.events)).toStrictEqual(
      [],
    );
  });

  it("end a startup wait at a pause asked while the ticket is on its way", async () => {
    const run = setup({ playCurrent: "1" });

    run.gates.start.holding = true;
    const asked = run.controller.playTracks(["a", "b"], 0);
    await settle();
    run.clock.monotonic += 100;
    await run.controller.togglePlay();
    run.clock.monotonic += 3000;
    run.gates.start.release("a");
    await asked;
    run.controller.sync(queueOf([one, two], "1"));
    await settle();

    expect(run.controller.getSnapshot().engineStatus).toBe("paused");

    // The play that follows counts its startup from its own press, not from the first ask.
    run.clock.monotonic += 5000;
    await run.controller.togglePlay();
    await settle();

    const startups = linesOf(run.flushReports())
      .flatMap((line) => line.events)
      .filter(Predicate.isTagged("StartupEnded"));

    expect(startups).toStrictEqual([
      StartupEnded.make({ positionSeconds: 0, durationMs: 0, endedBy: "playing" }),
    ]);
  });

  it("report an engine's failure, the fall back to a transcode and why, under each playback", async () => {
    const media = await mediaServer();
    const run = setup({ playCurrent: "1", baseUrl: media.baseUrl });

    try {
      run.record.broken.add(`${media.baseUrl}/media/music/stream/a?ticket=t1&p=original`);
      await run.controller.playTracks(["a"], 0);
      run.controller.sync(queueOf([one], "1"));

      await vi.waitFor(() => {
        expect(run.controller.getSnapshot().engineStatus).toBe("playing");
      });

      expect(linesOf(run.flushReports())).toStrictEqual([
        {
          ticket: "t1",
          startId: null,
          events: [
            Attached.make({ mode: "direct", engine: "html-audio" }),
            PlayerError.make({
              source: "html-audio",
              kind: "decode",
              detail: "Cannot decode",
              fatal: true,
            }),
            Recovery.make({ action: "transcode", reason: "The original failed to play (decode)" }),
          ],
        },
        {
          // The transcode is another playback of the same start, which it names.
          ticket: "t2",
          startId: "p1",
          events: [
            Attached.make({ mode: "audio-transcode", engine: "html-audio" }),
            StartupEnded.make({
              positionSeconds: 0,
              durationMs: 0,
              endedBy: "playing",
              stages: { negotiatedMs: 0 },
            }),
          ],
        },
      ]);
    } finally {
      run.stop();
      media.close();
    }
  });

  it("report a song it gave up on once every way to play it failed", async () => {
    const media = await mediaServer();
    const run = setup({ playCurrent: "1", baseUrl: media.baseUrl });

    try {
      run.record.broken.add(`${media.baseUrl}/media/music/stream/a?ticket=t1&p=original`);
      run.record.broken.add(`${media.baseUrl}/media/music/stream/a?ticket=t2&p=aac-320`);
      await run.controller.playTracks(["a"], 0);
      run.controller.sync(queueOf([one], "1"));

      // The player shows the engine's own line once it gave up.
      await vi.waitFor(() => {
        expect(run.controller.getSnapshot().error).toBe("Cannot decode");
      });

      expect(linesOf(run.flushReports()).at(-1)).toStrictEqual({
        ticket: "t2",
        startId: "p1",
        events: [
          Attached.make({ mode: "audio-transcode", engine: "html-audio" }),
          PlayerError.make({
            source: "html-audio",
            kind: "decode",
            detail: "Cannot decode",
            fatal: true,
          }),
          StartupEnded.make({
            positionSeconds: 0,
            durationMs: 0,
            endedBy: "closed",
            stages: { negotiatedMs: 0 },
          }),
          Unplayable.make({ reason: "failed" }),
        ],
      });
    } finally {
      run.stop();
      media.close();
    }
  });

  it("report a renewed ticket under the playback it started, and giving up when it is refused again", async () => {
    const run = setup({ playCurrent: "1" });

    run.record.refuse = 2;
    await run.controller.playTracks(["a"], 0);
    run.controller.sync(queueOf([one], "1"));
    await settle();

    expect(linesOf(run.flushReports())).toStrictEqual([
      {
        ticket: "t1",
        startId: null,
        events: [
          Attached.make({ mode: "direct", engine: "html-audio" }),
          PlayerError.make({
            source: "html-audio",
            kind: "expired",
            detail: "expired",
            fatal: true,
          }),
        ],
      },
      {
        ticket: "t2",
        startId: "p1",
        events: [
          Attached.make({ mode: "direct", engine: "html-audio" }),
          TicketRenewal.make({ trigger: "expired", renewed: true }),
          PlayerError.make({
            source: "html-audio",
            kind: "expired",
            detail: "expired",
            fatal: true,
          }),
          StartupEnded.make({
            positionSeconds: 0,
            durationMs: 0,
            endedBy: "closed",
            stages: { negotiatedMs: 0 },
          }),
          Unplayable.make({ reason: "refused" }),
        ],
      },
    ]);
  });

  it("report a renewal that got no ticket, and the song given up, under the playback before", async () => {
    const run = setup({ playCurrent: "1" });

    run.record.refuse = 1;
    run.gates.start.holding = true;
    const asked = run.controller.playTracks(["a"], 0);
    await settle();
    run.gates.start.release("a");
    await asked;
    run.controller.sync(queueOf([one], "1"));
    await settle();
    run.gates.start.fail("a", "This song can't be played");
    await settle();

    expect(linesOf(run.flushReports())).toStrictEqual([
      {
        ticket: "t1",
        startId: null,
        events: [
          Attached.make({ mode: "direct", engine: "html-audio" }),
          PlayerError.make({
            source: "html-audio",
            kind: "expired",
            detail: "expired",
            fatal: true,
          }),
          StartupEnded.make({
            positionSeconds: 0,
            durationMs: 0,
            endedBy: "closed",
            stages: { negotiatedMs: 0 },
          }),
          TicketRenewal.make({ trigger: "expired", renewed: false }),
          Unplayable.make({ reason: "refused" }),
        ],
      },
    ]);
  });

  it("report a ticket renewed as it came due, and the wait for it as a stall once it lasts", async () => {
    const run = setup({ playCurrent: "1", ticketMs: 60_000 });

    await run.controller.playTracks(["a"], 0);
    run.controller.sync(queueOf([one], "1"));
    await settle();
    await run.controller.togglePlay();
    run.flushReports();
    run.clock.now += 31_000;
    run.gates.start.holding = true;
    await run.controller.togglePlay();
    run.pass(600);
    run.gates.start.release("a");
    await settle();

    expect(linesOf(run.flushReports()).slice(-2)).toStrictEqual([
      { ticket: "t1", startId: null, events: [BufferingStarted.make({ positionSeconds: 0 })] },
      {
        ticket: "t2",
        startId: "p1",
        events: [
          Attached.make({ mode: "direct", engine: "html-audio" }),
          TicketRenewal.make({ trigger: "due", renewed: true }),
          BufferingEnded.make({ positionSeconds: 0, durationMs: 600, endedBy: "playing" }),
        ],
      },
    ]);
  });

  it("report no stall for a ticket renewed as soon as the song resumed", async () => {
    const run = setup({ playCurrent: "1", ticketMs: 60_000 });

    await run.controller.playTracks(["a"], 0);
    run.controller.sync(queueOf([one], "1"));
    await settle();
    await run.controller.togglePlay();
    run.flushReports();
    run.clock.now += 31_000;
    await run.controller.togglePlay();
    await settle();

    expect(linesOf(run.flushReports()).slice(-1)).toStrictEqual([
      {
        ticket: "t2",
        startId: "p1",
        events: [
          Attached.make({ mode: "direct", engine: "html-audio" }),
          TicketRenewal.make({ trigger: "due", renewed: true }),
        ],
      },
    ]);
  });

  it("end a stall at a skip while its renewed ticket is on its way, saying the renewal was under way, under the playback it began in", async () => {
    const run = setup({ playCurrent: "1", ticketMs: 60_000 });

    await run.controller.playTracks(["a", "b"], 0);
    run.controller.sync(queueOf([one, two], "1"));
    await settle();
    await run.controller.togglePlay();
    run.flushReports();
    run.clock.now += 31_000;
    run.gates.start.holding = true;
    await run.controller.togglePlay();
    await settle();
    run.pass(2000);
    void run.controller.next();
    await settle();

    expect(linesOf(run.flushReports()).at(-1)).toStrictEqual({
      ticket: "t1",
      startId: null,
      events: [
        BufferingStarted.make({ positionSeconds: 0 }),
        TicketRenewal.make({ trigger: "due", renewed: false, abandoned: true }),
        BufferingEnded.make({ positionSeconds: 0, durationMs: 2000, endedBy: "closed" }),
      ],
    });
  });

  it("report a renewal a seek interrupted once its ticket comes, and the stall across both", async () => {
    const run = setup({ playCurrent: "1", ticketMs: 60_000 });

    await run.controller.playTracks(["a"], 0);
    run.controller.sync(queueOf([one], "1"));
    await settle();
    await run.controller.togglePlay();
    run.flushReports();
    run.clock.now += 31_000;
    run.gates.start.holding = true;
    await run.controller.togglePlay();
    run.pass(100);
    run.controller.seek(30_000);
    run.pass(500);
    // The ticket the seek dropped answers, then the one the seek's load asks for after it.
    run.gates.start.release("a");
    await settle();
    run.gates.start.release("a");
    await settle();

    expect(run.controller.getSnapshot().engineStatus).toBe("playing");
    expect(linesOf(run.flushReports()).slice(-2)).toStrictEqual([
      { ticket: "t1", startId: null, events: [BufferingStarted.make({ positionSeconds: 30 })] },
      {
        ticket: "t3",
        startId: "p1",
        events: [
          Attached.make({ mode: "direct", engine: "html-audio" }),
          TicketRenewal.make({ trigger: "due", renewed: true }),
          BufferingEnded.make({ positionSeconds: 30, durationMs: 600, endedBy: "playing" }),
        ],
      },
    ]);
  });

  it("report no stall for seeks the engine plays on from at once", async () => {
    const run = await heard();
    const before = run.reported.length;

    // An engine waits for an instant at a seek within what it holds, as both engines do.
    for (const target of [20_000, 60_000, 30_000, 90_000, 10_000, 120_000]) {
      run.controller.seek(target);
      run.engine().emit({ type: "waiting" });
      run.pass(4);
      run.engine().emit({ type: "playing" });
      run.listen(2000);
    }

    expect(eventsAfter(run.flushReports(), before)).toStrictEqual([]);
  });

  it("report a wait after a seek once it lasts, from where it waits, with its whole length", async () => {
    const run = await heard();
    const before = run.reported.length;

    run.controller.seek(60_000);
    run.engine().emit({ type: "waiting" });
    run.pass(1000);
    // A second seek while it waits goes on with the same wait.
    run.controller.seek(90_000);
    run.engine().emit({ type: "waiting" });
    run.pass(1900);
    run.engine().emit({ type: "playing" });

    expect(eventsAfter(run.flushReports(), before)).toStrictEqual([
      BufferingStarted.make({ positionSeconds: 60 }),
      BufferingEnded.make({ positionSeconds: 90, durationMs: 2900, endedBy: "playing" }),
    ]);
  });

  it("report a stall that lasted, though nothing ran while it waited, as it ends", async () => {
    const run = await heard();
    const before = run.reported.length;

    run.engine().emit({ type: "waiting" });
    // A device asleep, or a hidden tab's held timers, runs nothing for a while.
    run.clock.monotonic += 1500;
    run.engine().emit({ type: "playing" });

    expect(eventsAfter(run.flushReports(), before)).toStrictEqual([
      BufferingStarted.make({ positionSeconds: 5 }),
      BufferingEnded.make({ positionSeconds: 5, durationMs: 1500, endedBy: "playing" }),
    ]);
  });

  it("end a stall that lasted as closed when the listener skips, and send its start as the page goes away", async () => {
    const run = await heard();
    const before = run.reported.length;

    run.engine().emit({ type: "waiting" });
    run.pass(300);

    expect(eventsAfter(run.leavePage(), before)).toStrictEqual([
      BufferingStarted.make({ positionSeconds: 5 }),
    ]);

    run.pass(700);
    await run.controller.next();
    await settle();

    expect(
      linesOf(run.flushReports().slice(before))
        .filter(({ ticket }) => ticket === "t1")
        .flatMap((line) => line.events),
    ).toStrictEqual([
      BufferingStarted.make({ positionSeconds: 5 }),
      BufferingEnded.make({ positionSeconds: 5, durationMs: 1000, endedBy: "closed" }),
    ]);
  });

  it("report no stall for a wait the listener's skip cut short", async () => {
    const run = await heard();
    const before = run.reported.length;

    run.engine().emit({ type: "waiting" });
    run.pass(100);
    await run.controller.next();
    await settle();

    expect(
      linesOf(run.flushReports().slice(before)).filter(({ ticket }) => ticket === "t1"),
    ).toStrictEqual([]);
  });

  it("time the startup of a session's song loaded paused from the session's play", async () => {
    const run = setup({ heldPlayState: true });
    const session = { playing: false };

    run.controller.followSession(jamAt(session));
    run.controller.sync(queueOf([entry("s", "s1")], "s1"));
    await settle();

    expect(run.controller.getSnapshot().engineStatus).toBe("paused");

    run.pass(5000);
    session.playing = true;
    const played = run.controller.followerPlayer("s1").play();
    run.pass(700);
    run.engine().answer();
    await played;

    expect(eventsOf(run.flushReports()).filter(Predicate.isTagged("StartupEnded"))).toStrictEqual([
      StartupEnded.make({ positionSeconds: 0, durationMs: 700, endedBy: "playing" }),
    ]);
  });

  it("time the startup of a session's song from the session's play while its ticket is on its way", async () => {
    const run = setup();
    const session = { playing: false };

    run.gates.start.holding = true;
    run.controller.followSession(jamAt(session));
    run.controller.sync(queueOf([entry("s", "s1")], "s1"));
    await settle();
    run.pass(200);
    session.playing = true;
    run.controller.sync(queueOf([entry("s", "s1")], "s1"));
    run.pass(400);
    run.gates.start.release("s");
    await settle();

    expect(run.controller.getSnapshot().engineStatus).toBe("playing");
    expect(eventsOf(run.flushReports()).filter(Predicate.isTagged("StartupEnded"))).toStrictEqual([
      StartupEnded.make({
        positionSeconds: 0,
        durationMs: 400,
        endedBy: "playing",
        stages: { negotiatedMs: 400 },
      }),
    ]);
  });

  it("time the startup of a song Connect loaded paused from Connect's play", async () => {
    const run = setup({ heldPlayState: true });

    run.controller.sync(queueOf([one], "1"));
    expect(run.controller.playCurrentAt("a", 0, false)).toBe(true);
    await settle();
    run.engine().answer();

    expect(run.controller.getSnapshot().engineStatus).toBe("paused");

    run.pass(3000);
    run.controller.steer(true, 0);
    run.pass(500);
    run.engine().answer();
    await settle();

    expect(run.controller.getSnapshot().engineStatus).toBe("playing");
    expect(eventsOf(run.flushReports()).filter(Predicate.isTagged("StartupEnded"))).toStrictEqual([
      StartupEnded.make({ positionSeconds: 0, durationMs: 500, endedBy: "playing" }),
    ]);
  });

  it("time the startup of a song Connect moved here from the listener's press while its ticket is on its way", async () => {
    const run = setup();

    run.controller.sync(queueOf([one, two], "1"));
    expect(run.controller.playCurrentAt("a", 0, false)).toBe(true);
    await settle();
    run.gates.start.holding = true;
    run.controller.sync(queueOf([one, two], "2"));
    await settle();
    run.pass(2000);
    const pressed = run.controller.togglePlay();
    run.pass(300);
    run.gates.start.release("b");
    await pressed;
    await settle();

    expect(run.controller.getSnapshot().engineStatus).toBe("playing");
    expect(eventsOf(run.flushReports()).filter(Predicate.isTagged("StartupEnded"))).toStrictEqual([
      StartupEnded.make({
        positionSeconds: 0,
        durationMs: 300,
        endedBy: "playing",
        stages: { negotiatedMs: 300 },
      }),
    ]);
  });

  it("report nothing of a song that follows without a gap, or of a copy on the device", async () => {
    const run = setup({ playCurrent: "1", copies: ["b"] });

    await run.controller.playTracks(["a", "b", "c"], 0);
    run.controller.sync(queueOf([one, two, entry("c", "3")], "1"));
    await settle();
    run.listen(190_000);
    await settle();
    run.engine().finish();
    await settle();
    run.engine().emit({ type: "waiting" });
    run.engine().emit({ type: "playing" });

    expect(linesOf(run.flushReports()).map(({ ticket }) => ticket)).toStrictEqual(["t1"]);
  });

  it("cap what one start reports, and say how many events it left out", async () => {
    const run = setup({ playCurrent: "1" });

    await run.controller.playTracks(["a"], 0);
    run.controller.sync(queueOf([one], "1"));
    await settle();
    run.listen(1000);

    for (let stall = 0; stall < 20; stall += 1) {
      run.engine().emit({ type: "waiting" });
      run.pass(300);
      run.engine().emit({ type: "playing" });
    }

    // The timer sends what fits; the count of what the start left out waits for its end.
    expect(linesOf(run.flushReports()).flatMap((line) => line.events)).toHaveLength(
      REPORT_LIMITS.perStart - 1,
    );

    const events = linesOf(run.leavePage()).flatMap((line) => line.events);

    // The count of what it left out is the start's last line.
    expect(events).toHaveLength(REPORT_LIMITS.perStart);
    expect(events.at(-1)).toStrictEqual(
      PlayerObservation.cases.EventsDropped.make({ count: 2 + 40 - (REPORT_LIMITS.perStart - 1) }),
    );
  });
});
