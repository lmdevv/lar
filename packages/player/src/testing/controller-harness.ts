import { createServer } from "node:http";

import type { ClientDiagnosticsRequest } from "@lar-media/contracts/diagnostics";
import { Result, Schema } from "effect";

import type { EngineEvent, EngineKind, EngineName, EngineSource, PlayerEngine } from "../engine";
import { messageOf } from "../failure";
import type { MediaSessionHandlers } from "../media-session";
import { PlaybackController } from "../playback-controller";
import type {
  ControllerEnvironment,
  EndedListen,
  ListenStore,
  MusicCommands,
  QueueEntry,
  QueueState,
  ResumePoint,
} from "../playback-controller";
import { makePlaybackReporter } from "../playback-reports";
import { SourceUnreachable, ticketSources } from "../source-resolver";
import type { PlayStart, SourceResolver } from "../source-resolver";

/*
 * The playback controller over a fake engine that answers at once, a recording core, and gates
 * that hold its calls, for the controller's own tests and Connect's.
 */

const SIX_HOURS = 6 * 60 * 60 * 1000;

export const BASE = "http://media.test";

export const NOT_DOWNLOADED = "This song isn’t downloaded";

/** Where the device's copy of `trackId` is. */
export const copyUrl = (trackId: string): string => `file:///copies/${trackId}`;

export const entry = (id: string, itemId: string, durationMs = 200_000): QueueEntry => ({
  itemId,
  autoplay: false,
  track: {
    id,
    title: `Song ${id}`,
    artist: "Artist",
    album: "Album",
    artUrl: null,
    durationMs,
    codec: "AAC",
    lossless: false,
  },
});

/** A queue whose listing is whole unless `fields` says its pages are still loading. */
export const queueOf = (
  entries: ReadonlyArray<QueueEntry>,
  current: string | null,
  fields: Partial<QueueState> = {},
): QueueState => ({
  entries,
  complete: true,
  current,
  shuffle: false,
  repeat: "off",
  autoplay: false,
  ...fields,
});

interface Load {
  readonly kind: EngineKind;
  readonly url: string;
  readonly startMs: number;
}

interface EngineRecord {
  readonly created: Array<EngineKind>;
  readonly loads: Array<Load>;
  readonly preloads: Array<EngineSource | null>;
  readonly seeks: Array<number>;
  /** Every stream the engine started, by a load or by moving on to its preload, in order. */
  readonly played: Array<string>;
  volume: number;
  plays: number;
  pauses: number;
  /** Times the output was primed inside a tap. */
  unlocks: number;
  /** Loads still to come that the server refuses, as an expired ticket. */
  refuse: number;
  /** Sources that fail to decode, as a damaged copy on the device. */
  readonly broken: Set<string>;
}

/** The engine each kind of fake stands in for. */
const ENGINE_NAMES: Readonly<Record<EngineKind, EngineName>> = {
  mse: "mse",
  html: "html-audio",
  cast: "cast",
};

type FakeEngine = PlayerEngine & {
  readonly emit: (event: EngineEvent) => void;
  /** Plays the current source to its end: moves on to the preload, as both engines do, or ends. */
  readonly finish: () => void;
  /** Sends the `playing` and `paused` events a held engine kept back, in order. */
  readonly answer: () => void;
};

/**
 * An engine that plays at once: it answers each call with the events a real one would send, and
 * keeps a preload across loads of other sources, as both real engines do. A `held` one keeps its
 * `playing` and `paused` events until `answer`. A load the `buffering` gate holds buffers, and still
 * does once it resolves, as a stream that opened before enough of it arrived to play.
 */
const instantEngine = (
  kind: EngineKind,
  record: EngineRecord,
  held = false,
  buffering: Gate | null = null,
): FakeEngine => {
  const listeners = new Set<(event: EngineEvent) => void>();
  let paused = true;
  let positionMs = 0;
  let current: EngineSource | null = null;
  let queued: EngineSource | null = null;
  const unanswered: Array<EngineEvent> = [];

  const deliver = (event: EngineEvent): void => {
    for (const listener of listeners) listener(event);
  };

  const emit = (event: EngineEvent): void => {
    if (event.type === "time") positionMs = event.positionMs;

    if (event.type === "playing") paused = false;
    else if (event.type === "paused" || event.type === "ended") paused = true;

    deliver(event);
  };

  const turn = (play: boolean): void => {
    const event: EngineEvent = { type: play ? "playing" : "paused" };

    if (!held) {
      emit(event);

      return;
    }

    // An element that already plays, or is paused, says nothing again.
    if (paused === !play) return;
    paused = !play;
    unanswered.push(event);
  };

  record.created.push(kind);

  return {
    name: ENGINE_NAMES[kind],
    emit,
    finish: () => {
      const next = queued;

      if (next === null) {
        emit({ type: "ended" });

        return;
      }

      current = next;
      queued = null;
      positionMs = 0;
      record.played.push(next.url);
      emit({ type: "advanced", key: next.key });
    },
    samplePlayback: () => ({ positionMs, playing: !paused }),
    load: async (source, startMs, autoplay) => {
      // Events held for the source before describe a stream the player let go of.
      unanswered.splice(0);
      record.loads.push({ kind, url: source.url, startMs });
      record.played.push(source.url);
      current = source;

      if (queued?.url === source.url) queued = null;
      positionMs = startMs;

      if (record.refuse > 0) {
        record.refuse -= 1;
        emit({ type: "error", reason: "expired", message: "expired" });

        return;
      }

      if (record.broken.has(source.url)) {
        emit({ type: "error", reason: "decode", message: "Cannot decode" });

        return;
      }

      if (buffering?.holding === true) {
        paused = !autoplay;
        deliver({ type: "waiting" });
        await buffering.pass(source.url);

        return;
      }

      emit({ type: autoplay ? "playing" : "paused" });
    },
    preload: (source) => {
      record.preloads.push(source);
      queued = source;
    },
    answer: () => {
      for (const event of unanswered.splice(0)) deliver(event);
    },
    play: async () => {
      if (current === null) return;
      record.plays += 1;
      turn(true);
    },
    pause: () => {
      record.pauses += 1;
      turn(false);
    },
    seek: (target) => {
      record.seeks.push(target);
      emit({ type: "time", positionMs: target });
    },
    setVolume: (volume) => {
      record.volume = volume;
    },
    unlock: () => {
      record.unlocks += 1;
    },
    unload: () => {
      unanswered.splice(0);
      paused = true;
      positionMs = 0;
      current = null;
      queued = null;
    },
    subscribe: (listener) => {
      listeners.add(listener);

      return () => {
        listeners.delete(listener);
      };
    },
  };
};

/** One batch of diagnostics the player sent, and the media service it went to. */
export interface SentBatch {
  readonly mediaBaseUrl: string;
  readonly request: ClientDiagnosticsRequest;
}

interface Sent {
  readonly name: "play" | "jump" | "report" | "start";
  readonly args: ReadonlyArray<unknown>;
}

/** A start the controller recorded in history (`music.play.report`), and when it began playing. */
interface Recorded {
  readonly trackId: string;
  readonly playbackId: string;
  readonly startedAt: number;
}

/**
 * A `music.play.end` call the controller made: the starts it sent, and how far it measured the
 * server's clock ahead of its own.
 */
interface EndCall {
  readonly listens: ReadonlyArray<EndedListen>;
  readonly clockOffsetMs: number;
}

/**
 * A device's store of starts not sent yet, which outlives a player as a page's storage outlives a
 * page load: hand one to a second `setup` to launch again on the same device.
 */
export class DeviceListens implements ListenStore {
  kept: ReadonlyArray<EndedListen> = [];
  /** What `takeLeft` waits for before it answers, as a slow keychain read does. */
  answering: Promise<void> = Promise.resolve();

  readonly takeLeft = async (): Promise<ReadonlyArray<EndedListen>> => {
    await this.answering;

    return this.kept;
  };

  readonly keep = (listens: ReadonlyArray<EndedListen>): void => {
    this.kept = listens;
  };
}

/** A start as the listening log saved it, its times on the server's clock. */
interface SavedListen {
  readonly trackId: string;
  readonly startedAt: number;
  readonly endedAt: number;
}

/**
 * The core as a device reaches it over one socket, as a Convex client does: a call made while the
 * socket is shut waits, and runs once it opens, with the arguments it was made with. It carries
 * `music.play.end` and `core.server.time`.
 */
class CoreSocket {
  #open = true;
  readonly #waiting: Array<() => void> = [];

  /** Shuts or opens the socket, as a server going out of reach and coming back does. */
  setOpen(open: boolean): void {
    this.#open = open;

    if (open) for (const send of this.#waiting.splice(0)) send();
  }

  /** Waits until the socket is open. */
  readonly delivered = (): Promise<void> =>
    this.#open
      ? Promise.resolve()
      : new Promise((resolve) => {
          this.#waiting.push(resolve);
        });
}

interface HeldCall {
  readonly id: string;
  readonly release: () => void;
  readonly fail: (error: Error) => void;
}

/** Holds the calls through it while `holding` is set, until the test settles each one by id. */
class Gate {
  holding = false;
  readonly #held: Array<HeldCall> = [];

  /** Resolves at once, or once the test settles the call when the gate holds. */
  pass(id: string): Promise<void> {
    if (!this.holding) return Promise.resolve();

    return new Promise((resolve, reject) => {
      this.#held.push({ id, release: resolve, fail: reject });
    });
  }

  release(id: string): void {
    this.#take(id).release();
  }

  fail(id: string, message: string): void {
    this.#take(id).fail(new Error(message));
  }

  #take(id: string): HeldCall {
    const at = this.#held.findIndex((call) => call.id === id);
    const [call] = at === -1 ? [] : this.#held.splice(at, 1);

    if (call === undefined) throw new Error(`No call for ${id} is held`);

    return call;
  }
}

/** Waits a macrotask turn, so every awaited call inside the controller settles first. */
/** What the system media controls (headset, lock screen, media keys) call while started. */
interface SystemControls {
  handlers: MediaSessionHandlers | null;
  /** How many times the controller called `NowPlayingControls.commanded`. */
  commanded: number;
}

/** Resolves once `ready` holds, checking every 10 ms; fails once `deadline` passes. */
export const until = async (
  ready: () => boolean,
  deadline = Date.now() + 10_000,
): Promise<void> => {
  if (ready()) return;

  if (Date.now() > deadline) throw new Error("Timed out waiting");
  await new Promise((resolve) => {
    setTimeout(resolve, 10);
  });
  await until(ready, deadline);
};

const ListeningAddress = Schema.decodeUnknownSync(Schema.Struct({ port: Schema.Int }));

/** A media server whose health check answers while `healthy` is set, and fails while it is not. */
export const mediaServer = async () => {
  const state = { healthy: true };

  const server = createServer((request, response) => {
    response.writeHead(request.url === "/api/health" && state.healthy ? 200 : 503).end();
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });

  const { port } = ListeningAddress(server.address());

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    state,
    close: () => {
      server.close();
    },
  };
};

export const settle = (): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, 0);
  });

export const setup = (
  options: {
    readonly radio?: ControllerEnvironment["radio"];
    readonly gapless?: boolean;
    readonly mse?: boolean;
    readonly ticketMs?: number;
    readonly resume?: ResumePoint | null;
    readonly playCurrent?: string;
    readonly jumpRevisions?: ReadonlyArray<number>;
    readonly baseUrl?: string;
    /** Songs the device holds a copy of, which play from it before any stream. */
    readonly copies?: ReadonlyArray<string>;
    /** Songs whose copy on the device fails to decode. */
    readonly broken?: ReadonlyArray<string>;
    /** The server can't be asked: a song without a copy is unreachable. */
    readonly offline?: boolean;
    /**
     * The engine plays or pauses at once but says so only when the test calls `answer` on it, as
     * an audio element fires `playing` and `pause` a task after `play()` and `pause()`.
     */
    readonly heldPlayState?: boolean;
    /** The device's store of starts not sent yet; a new, empty one by default. */
    readonly listens?: DeviceListens;
    /** How far the server's clock runs ahead of the device's; 0 by default. */
    readonly serverAheadMs?: number;
  } = {},
) => {
  const record: EngineRecord = {
    created: [],
    loads: [],
    preloads: [],
    seeks: [],
    played: [],
    volume: 1,
    plays: 0,
    pauses: 0,
    unlocks: 0,
    refuse: 0,
    broken: new Set((options.broken ?? []).map(copyUrl)),
  };

  /**
   * Hold `music.queue.play` (keyed `play`), `music.tracks.get`, `music.play.start`,
   * `music.queue.jump` and `music.play.report`, keyed by their id, and `music.play.end`, keyed by
   * the songs it sends joined by commas. `load` holds the engine's loads, keyed by their URL.
   */
  const gates = {
    play: new Gate(),
    track: new Gate(),
    start: new Gate(),
    jump: new Gate(),
    report: new Gate(),
    end: new Gate(),
    load: new Gate(),
  };

  const engines: Array<FakeEngine> = [];
  const sent: Array<Sent> = [];
  const clock = { now: 1_000_000, monotonic: 0 };
  /** The controller's timers, each due at a time on the monotonic clock. */
  const timers: Array<{ readonly at: number; readonly run: () => void; live: boolean }> = [];
  const saved: Array<ResumePoint | null> = [];
  const systemControls: SystemControls = { handlers: null, commanded: 0 };
  let starts = 0;

  const start = async (trackId: string): Promise<PlayStart> => {
    starts += 1;
    const number = starts;
    sent.push({ name: "start", args: [trackId] });
    await gates.start.pass(trackId);

    return {
      playbackId: `p${number}`,
      startedAt: 5,
      ticket: `t${number}`,
      expiresAt: 5 + (options.ticketMs ?? SIX_HOURS),
    };
  };

  /** The songs `music.tracks.get` was asked for, in order. */
  const lookups: Array<string> = [];

  /** Every start recorded in history, in order. */
  const history: Array<Recorded> = [];

  /** Every `music.play.end` call, landed or not, in order. */
  const ends: Array<EndCall> = [];

  /** Every start the listening log received, in the order their calls landed, sent twice or not. */
  const listened: Array<EndedListen> = [];

  const listens = options.listens ?? new DeviceListens();

  /** The socket `music.play.end` and `core.server.time` reach the core over. */
  const socket = new CoreSocket();

  /** The server's clock now. */
  const serverNow = (): number => clock.now + (options.serverAheadMs ?? 0);

  /** Every start the listening log saved, by the server's clock, in the order their calls ran. */
  const savedListens: Array<SavedListen> = [];

  /** The entry `music.queue.play` answers, read as each call answers, so a test can change it. */
  const answer = { current: options.playCurrent ?? "new" };

  const revisions = [...(options.jumpRevisions ?? [])];

  const commands: MusicCommands = {
    play: async (trackIds, index, shuffle) => {
      // Shuffle shows only when the play sets it, as the command leaves it out otherwise.
      sent.push({
        name: "play",
        args: shuffle === undefined ? [trackIds, index] : [trackIds, index, shuffle],
      });
      await gates.play.pass("play");

      return { current: answer.current };
    },
    track: async (trackId) => {
      lookups.push(trackId);
      await gates.track.pass(trackId);

      return entry(trackId, trackId).track;
    },
    jump: async (itemId, request) => {
      const revision = request?.withRevision ? revisions.shift() : null;

      sent.push({ name: "jump", args: [itemId] });
      await gates.jump.pass(itemId);

      return revision;
    },
    report: async (trackId, playbackId, startedAt) => {
      sent.push({ name: "report", args: [trackId, playbackId] });
      history.push({ trackId, playbackId, startedAt });
      await gates.report.pass(trackId);
    },
    end: async (sentListens, clockOffsetMs) => {
      ends.push({ listens: sentListens, clockOffsetMs });
      await socket.delivered();
      await gates.end.pass(sentListens.map((listen) => listen.trackId).join(","));
      listened.push(...sentListens);

      // As `music.play.end` does: each time moves onto the server's clock by the offset sent.
      savedListens.push(
        ...sentListens.map((listen) => ({
          trackId: listen.trackId,
          startedAt: listen.startedAt + clockOffsetMs,
          endedAt: listen.endedAt + clockOffsetMs,
        })),
      );
    },
    serverTime: async () => {
      await socket.delivered();

      return serverNow();
    },
  };

  /** Every batch of diagnostics the player sent, and where to, in order. */
  const reported: Array<SentBatch> = [];
  /** The reports' next flush, which `flushReports` runs as its timer would. */
  let reportFlush: (() => void) | null = null;

  const reports = makePlaybackReporter({
    platform: "web",
    now: () => clock.now,
    send: async (mediaBaseUrl, request) => {
      reported.push({ mediaBaseUrl, request });
    },
    schedule: (run) => {
      reportFlush = run;

      return () => {
        reportFlush = null;
      };
    },
  });

  /** Sends the diagnostics queued so far, as the reports' timer does once it runs out. */
  const flushReports = (): ReadonlyArray<SentBatch> => {
    reportFlush?.();

    return reported;
  };

  /** Sends the diagnostics queued and held so far, as the host does when its page goes away. */
  const leavePage = (): ReadonlyArray<SentBatch> => {
    reports.flush();

    return reported;
  };

  /**
   * Moves both clocks on by `ms`, running each of the controller's timers that comes due on the
   * way, as time passing does.
   */
  const pass = (ms: number): void => {
    const end = clock.monotonic + ms;

    const nextDue = () =>
      timers
        .filter((timer) => timer.live && timer.at <= end)
        .reduce<(typeof timers)[number] | undefined>(
          (soonest, timer) => (soonest === undefined || timer.at < soonest.at ? timer : soonest),
          undefined,
        );

    for (let due = nextDue(); due !== undefined; due = nextDue()) {
      // A timer a test moved the clock past runs now.
      const at = Math.max(due.at, clock.monotonic);

      due.live = false;
      clock.now += at - clock.monotonic;
      clock.monotonic = at;
      due.run();
    }

    clock.now += end - clock.monotonic;
    clock.monotonic = end;
  };

  const env: ControllerEnvironment = {
    radio: options.radio,
    canPlay: () => true,
    now: () => clock.now,
    monotonicNow: () => clock.monotonic,
    schedule: (run, ms) => {
      const timer = { at: clock.monotonic + ms, run, live: true };

      timers.push(timer);

      return () => {
        timer.live = false;
      };
    },
    settings: { quality: "lossless", volume: 1, gapless: options.gapless ?? true },
    saveQuality: () => {},
    saveVolume: () => {},
    nowPlaying: {
      setHandlers: (handlers) => {
        systemControls.handlers = handlers;
      },
      show: () => {},
      commanded: () => {
        systemControls.commanded += 1;
      },
    },
    describe: messageOf,
    resume: {
      load: () => options.resume ?? null,
      save: (point) => {
        saved.push(point);
      },
    },
    listens,
    utcOffsetMinutes: () => 60,
    reports,
  };

  const copies = new Set(options.copies ?? []);
  /** Set once the device stops waiting for the server: a ticket that answers later counts as none. */
  const device = { away: false };
  /** The copies the player stopped playing, by URL, in order. */
  const discarded: Array<string> = [];

  const streams = ticketSources(start, {
    now: () => clock.now,
    baseUrl: options.baseUrl ?? BASE,
    describe: messageOf,
  });

  /** A device's resolver: its copy of a song first, else a stream, else nothing while offline. */
  const sources: SourceResolver = {
    resolve: async (track, profile, reach) => {
      if (copies.has(track.id)) {
        return Result.succeed({
          origin: "local",
          profile: "aac-320",
          renewAt: Number.MAX_SAFE_INTEGER,
          playbackId: `local-${track.id}`,
          source: {
            key: `${track.id}:local`,
            url: copyUrl(track.id),
            durationMs: track.durationMs,
            finished: true,
          },
        });
      }

      if (options.offline === true) {
        return Result.fail(new SourceUnreachable({ message: NOT_DOWNLOADED }));
      }

      const streamed = await streams.resolve(track, profile, reach);

      return device.away
        ? Result.fail(new SourceUnreachable({ message: NOT_DOWNLOADED }))
        : streamed;
    },
    discard: (trackId, url) => {
      discarded.push(url);

      if (url === copyUrl(trackId)) copies.delete(trackId);
    },
  };

  const controller = new PlaybackController(
    commands,
    sources,
    {
      mse: options.mse === true ? { flac: true, changeType: true } : null,
      create: (kind) => {
        const engine = instantEngine(kind, record, options.heldPlayState === true, gates.load);

        engines.push(engine);

        return engine;
      },
    },
    env,
  );

  const stop = controller.start();
  const engine = (): FakeEngine => engines.at(-1) ?? instantEngine("html", record);

  /**
   * Plays on for `ms`: moves both clocks on a second at a time, and has the engine report the song
   * that much further each time, as a playing engine does.
   */
  const listen = (ms: number): void => {
    for (let left = ms; left > 0; left -= 1000) {
      const step = Math.min(1000, left);
      const playing = engine();

      pass(step);
      playing.emit({ type: "time", positionMs: playing.samplePlayback().positionMs + step });
    }
  };

  /** A Cast receiver named `name` that plays at once, whose engine `engine()` answers from now. */
  const receiver = (name: string | null) => {
    const played = instantEngine("cast", record);
    const listeners = new Set<(volume: number) => void>();
    const level = { current: 0.5 };

    engines.push(played);

    return {
      engine: {
        ...played,
        volume: () => level.current,
        watchVolume: (listener: (volume: number) => void) => {
          listeners.add(listener);

          return () => {
            listeners.delete(listener);
          };
        },
      },
      name,
      profileFor: () => "aac-320" as const,
      /** The TV's own remote sets its volume. */
      turnTo: (volume: number) => {
        level.current = volume;

        for (const listener of listeners) listener(volume);
      },
    };
  };

  return {
    controller,
    record,
    sent,
    history,
    ends,
    listened,
    listens,
    socket,
    savedListens,
    listen,
    pass,
    lookups,
    clock,
    saved,
    stop,
    engine,
    gates,
    answer,
    discarded,
    device,
    systemControls,
    receiver,
    reported,
    flushReports,
    leavePage,
  };
};

export const names = (sent: ReadonlyArray<Sent>): ReadonlyArray<string> =>
  sent.map((call) => `${call.name}:${call.args.join(",")}`);
