import { describe, expect, it } from "vitest";

import type { DomainItem } from "../../../commands/access";
import type { Id, TableNames } from "../../../convex/_generated/dataModel";
import type { Ask } from "../../../convex/core/connect/model";
import {
  changed,
  controlAsk,
  loadAsk,
  moveAsk,
  nextRevision,
  ONLINE_MS,
  playbackOf,
  positionAt,
  settledAfter,
} from "../../../convex/core/connect/playback";
import type { Player, Request } from "../../../convex/core/connect/playback";

// SAFETY: a type predicate, not checked by the compiler. A Convex id is an opaque string; these
// functions only compare ids for equality and never send one to a backend.
const isIdOf = <Table extends TableNames>(table: Table, value: string): value is Id<Table> =>
  value.startsWith(`${table}:`);

const idOf = <Table extends TableNames>(table: Table, name: string): Id<Table> => {
  const value = `${table}:${name}`;

  if (!isIdOf(table, value)) throw new Error(`${value} is not a ${table} id`);

  return value;
};

const TV = idOf("devices", "tv");

const LUCIA = idOf("authSessions", "lucia-tile");

const AIKO = idOf("authSessions", "aiko-tile");

const FILM: DomainItem = { domain: "movies", ref: { type: "title", id: idOf("titles", "film") } };

const SONG: DomainItem = { domain: "music", ref: { type: "track", id: idOf("tracks", "one") } };

const NEXT: DomainItem = { domain: "music", ref: { type: "track", id: idOf("tracks", "two") } };

const ALBUM: DomainItem = { domain: "music", ref: { type: "album", id: idOf("albums", "lp") } };

const player = (fields: Partial<Omit<Player, "_id" | "_creationTime">> = {}): Player => ({
  _id: idOf("connectPlayers", "tv"),
  _creationTime: 0,
  deviceId: TV,
  reporter: LUCIA,
  output: { kind: "local" },
  playback: { item: FILM, playing: true, positionMs: 60_000 },
  settled: 0,
  reportedAt: 1_000,
  ...fields,
});

const pause = (item: DomainItem): Ask => ({
  kind: "transport",
  item,
  playing: false,
  positionMs: 61_000,
  at: 2_000,
});

const request = (fields: Partial<Omit<Request, "_id" | "_creationTime">> = {}): Request => ({
  _id: idOf("connectRequests", "tv"),
  _creationTime: 0,
  deviceId: TV,
  reporter: LUCIA,
  revision: 1,
  ask: pause(FILM),
  ...fields,
});

describe("what a device plays, as controllers see it", () => {
  it("is the report, held at the time it arrived, while no request waits", () => {
    expect(playbackOf(player(), null)).toEqual({
      item: FILM,
      playing: true,
      positionMs: 60_000,
      at: 1_000,
      pending: false,
      loading: null,
    });
  });

  it("is the request at once, before the device applies it", () => {
    expect(playbackOf(player(), request())).toEqual({
      item: FILM,
      playing: false,
      positionMs: 61_000,
      at: 2_000,
      pending: true,
      loading: null,
    });
  });

  it("is the report again once the device says it applied the request", () => {
    const paused = player({
      settled: 1,
      playback: { item: FILM, playing: false, positionMs: 61_020 },
      reportedAt: 2_040,
    });

    expect(playbackOf(paused, request())).toMatchObject({ playing: false, pending: false });
  });

  it("keeps the request when a late report still names an older revision", () => {
    expect(playbackOf(player({ reportedAt: 2_100 }), request())).toMatchObject({
      playing: false,
      pending: true,
    });
  });

  it("drops a request made for the playback of a session that no longer reports", () => {
    expect(playbackOf(player({ reporter: AIKO }), request())).toMatchObject({
      playing: true,
      pending: false,
    });
  });

  it("is nothing while the device plays nothing and no load waits", () => {
    expect(playbackOf(player({ playback: null }), request())).toBeNull();
  });

  it("drops a pause sent for a song once the device reports the next one", () => {
    const moved = player({ playback: { item: NEXT, playing: true, positionMs: 1_000 } });

    expect(playbackOf(moved, request({ ask: pause(SONG) }))).toMatchObject({
      item: NEXT,
      playing: true,
      pending: false,
    });
  });

  it("is the load it has not applied, whatever it plays or whether it plays", () => {
    const loading = request({ ask: loadAsk(ALBUM, 30_000, 2_000, 1) });

    const expected = {
      item: ALBUM,
      playing: true,
      positionMs: 30_000,
      at: 2_000,
      pending: true,
      loading: 1,
    };

    expect(playbackOf(player(), loading)).toEqual(expected);
    expect(playbackOf(player({ playback: null }), loading)).toEqual(expected);
  });

  it("is nothing from the moment playback moves away, whatever a late report says", () => {
    const stopped = request({ ask: { kind: "stop", at: 2_000 } });

    expect(playbackOf(player({ reportedAt: 2_100 }), stopped)).toBeNull();
  });
});

describe("what control and move ask", () => {
  const reported = {
    item: SONG,
    playing: true,
    positionMs: 10_000,
    at: 1_000,
    pending: false,
    loading: null,
  };

  it("asks a pause of the item the device plays", () => {
    expect(controlAsk(reported, { playing: false }, 1_500)).toEqual({
      kind: "transport",
      item: SONG,
      playing: false,
      positionMs: 10_500,
      at: 1_500,
    });
  });

  it("asks a pause during a load as that same load, so a device that started it only pauses", () => {
    const loading = { ...reported, item: ALBUM, pending: true, loading: 3 };

    expect(controlAsk(loading, { playing: false }, 1_500)).toEqual({
      kind: "load",
      item: ALBUM,
      playing: false,
      positionMs: 10_500,
      at: 1_500,
      loadRevision: 3,
    });
  });

  it("keeps the first load's revision through every change while it waits", () => {
    const loading = { ...reported, item: ALBUM, pending: true, loading: 3 };
    const paused = controlAsk(loading, { playing: false }, 1_500);
    const waiting = playbackOf(player(), request({ ask: paused, revision: 4 }));

    expect(waiting).toMatchObject({ item: ALBUM, playing: false, loading: 3 });

    if (waiting === null) throw new Error("a paused load still shows its item");

    expect(controlAsk(waiting, { positionMs: 20_000 }, 1_700)).toMatchObject({
      kind: "load",
      playing: false,
      positionMs: 20_000,
      loadRevision: 3,
    });
  });

  it("loads an item under the revision that asks for it", () => {
    expect(loadAsk(ALBUM, 30_000, 2_000, 7)).toEqual({
      kind: "load",
      item: ALBUM,
      playing: true,
      positionMs: 30_000,
      at: 2_000,
      loadRevision: 7,
    });
  });

  it("moves the item, playing or paused as it is, at its position now", () => {
    expect(moveAsk(reported, 1_800, 2)).toEqual({
      kind: "load",
      item: SONG,
      playing: true,
      positionMs: 10_800,
      at: 1_800,
      loadRevision: 2,
    });
    expect(moveAsk({ ...reported, playing: false }, 9_000, 2)).toMatchObject({
      playing: false,
      positionMs: 10_000,
    });
  });
});

describe("a position in server time", () => {
  it("moves on while playing and holds while paused", () => {
    expect(positionAt({ playing: true, positionMs: 60_000, at: 1_000 }, 1_250)).toBe(60_250);
    expect(positionAt({ playing: false, positionMs: 60_000, at: 1_000 }, 9_000)).toBe(60_000);
  });

  it("never runs backwards when a clock reads earlier than the anchor", () => {
    expect(positionAt({ playing: true, positionMs: 60_000, at: 1_000 }, 900)).toBe(60_000);
  });
});

describe("a change a controller asks for", () => {
  const playing = { playing: true, positionMs: 60_000, at: 1_000 };

  it("pauses where playback is at that moment", () => {
    expect(changed(playing, { playing: false }, 1_500)).toEqual({
      playing: false,
      positionMs: 60_500,
      at: 1_500,
    });
  });

  it("seeks and keeps playing", () => {
    expect(changed(playing, { positionMs: 5_000 }, 1_500)).toEqual({
      playing: true,
      positionMs: 5_000,
      at: 1_500,
    });
  });

  it("resumes from where a pause held", () => {
    const paused = { playing: false, positionMs: 60_500, at: 1_500 };

    expect(changed(paused, { playing: true }, 9_000)).toEqual({
      playing: true,
      positionMs: 60_500,
      at: 9_000,
    });
  });
});

describe("revisions", () => {
  it("number each request above the last one", () => {
    expect(nextRevision(null)).toBe(1);
    expect(nextRevision(request({ revision: 3 }))).toBe(4);
  });

  it("never go down for one reporter, so a restarted app does not apply a request again", () => {
    expect(settledAfter(player({ settled: 5 }), LUCIA, 0, 7, 2_000)).toBe(5);
    expect(settledAfter(player({ settled: 5 }), LUCIA, 6, 7, 2_000)).toBe(6);
  });

  it("settle every request a reporter missed while it was offline", () => {
    expect(settledAfter(player({ settled: 5 }), LUCIA, 0, 7, 1_000 + ONLINE_MS + 1)).toBe(7);
  });

  it("settle every request made before a new reporter, whatever it says it applied", () => {
    expect(settledAfter(player({ settled: 5 }), AIKO, 0, 7, 2_000)).toBe(7);
    expect(settledAfter(null, AIKO, 0, 2, 2_000)).toBe(2);
  });
});
