import { register } from "../../commands/music/lyrics";
import type { Doc } from "../_generated/dataModel";
import { holdKind, activeJobFor } from "../core/jobs/store";
import { fail } from "../core/lib/errors";
import { requireServer } from "../core/permissions/authorize";
import { reachOf } from "../core/permissions/grants";
import { callBudget } from "../movies/reads";
import { requireEditableTrack, trackPlayer, walkMusicLibraries } from "./access";
import { NO_COST, meterFrom } from "./budget";
import { discoverMore, lookupOf, remoteLyricsOn, startBackfill } from "./lyricLookups";
import type { LyricSet } from "./validators";
import { musicStore } from "./write";

type Body = LyricSet["body"];

type SyncedSet = LyricSet & { readonly body: Extract<Body, { readonly lines: unknown }> };

type PlainSet = LyricSet & { readonly body: Extract<Body, { readonly text: unknown }> };

const isSynced = (set: LyricSet): set is SyncedSet => "lines" in set.body;

const isPlain = (set: LyricSet): set is PlainSet => "text" in set.body;

/** A lyric file beside the song beats a tag inside it, and both beat LRCLIB. */
const originRank = (set: LyricSet): number => {
  if ("fileName" in set.origin) return 0;

  return "tag" in set.origin ? 1 : 2;
};

/** Word timing beats line timing. */
const wordRank = (set: SyncedSet): number =>
  set.body.lines.some((line) => line.words !== null) ? 0 : 1;

/** The first set in `sets` that `rank` puts first, or undefined. */
const best = <Lyrics extends LyricSet>(
  sets: ReadonlyArray<Lyrics>,
  rank: (set: Lyrics) => number,
): Lyrics | undefined =>
  sets.reduce<Lyrics | undefined>(
    (found, set) => (found === undefined || rank(set) < rank(found) ? set : found),
    undefined,
  );

const bestSynced = (sets: ReadonlyArray<LyricSet>): SyncedSet | undefined =>
  best(
    sets.filter((set) => set.kind === "main").filter(isSynced),
    (set) => originRank(set) * 2 + wordRank(set),
  );

const bestPlain = (sets: ReadonlyArray<LyricSet>): PlainSet | undefined =>
  best(sets.filter((set) => set.kind === "main").filter(isPlain), originRank);

const originOf = (origin: LyricSet["origin"]) => {
  if ("fileName" in origin) {
    return { type: "sidecar" as const, fileName: origin.fileName, format: origin.format };
  }

  return "tag" in origin
    ? { type: "embedded" as const, tag: origin.tag }
    : { type: "lrclib" as const, recordId: origin.recordId };
};

/** A stored lyric set as the music commands answer it. */
const presented = (set: LyricSet) => ({
  kind: set.kind,
  lang: set.lang,
  origin: originOf(set.origin),
  body:
    "lines" in set.body
      ? { type: "synced" as const, lines: set.body.lines }
      : { type: "plain" as const, text: set.body.text },
});

/** The chosen set from `source`, with every other set from the same source in `extras`. */
const chosen = (
  status: "synced" | "plain",
  source: "file" | "lrclib",
  sets: ReadonlyArray<LyricSet>,
  main: LyricSet,
) => ({
  status,
  source,
  main: presented(main),
  extras: sets.flatMap((set) => (set === main ? [] : [presented(set)])),
});

type Line = SyncedSet["body"]["lines"][number];

const movedLine = (line: Line, ms: number): Line => {
  const at = (time: number | null) => (time === null ? null : Math.max(0, time + ms));

  return {
    ...line,
    startMs: Math.max(0, line.startMs + ms),
    endMs: at(line.endMs),
    words:
      line.words?.map((word) => ({
        ...word,
        startMs: Math.max(0, word.startMs + ms),
        endMs: at(word.endMs),
      })) ?? null,
  };
};

const moved = (set: LyricSet, ms: number): LyricSet =>
  isSynced(set)
    ? { ...set, body: { ...set.body, lines: set.body.lines.map((line) => movedLine(line, ms)) } }
    : set;

/** How far a song's LRCLIB lyrics are moved, and who says so; null when they are not. */
const shiftOf = (row: Doc<"lrclibLyrics"> | null) => {
  if (row?.answer.status !== "found") return null;

  const ms = row.shiftMs ?? row.answer.audioShiftMs ?? 0;

  return ms === 0
    ? null
    : { ms, by: row.shiftMs === undefined ? ("audio" as const) : ("editor" as const) };
};

/** What LRCLIB is known to hold for the song now. */
type Remote =
  | { readonly state: "none" }
  | { readonly state: "pending" }
  | { readonly state: "instrumental" }
  | {
      readonly state: "found";
      readonly sets: ReadonlyArray<LyricSet>;
      readonly shift: ReturnType<typeof shiftOf>;
    };

/**
 * The lyrics to show: the song's synced lyrics, then LRCLIB's synced lyrics, then the song's plain
 * lyrics, then LRCLIB's plain lyrics; the song's own lyrics also beat an LRCLIB instrumental
 * answer. Among one source's sets, a file beside the song beats a tag inside it, and word timing
 * beats line timing; among sets still equal, the first. While a lookup is pending, the song's plain
 * lyrics show as its fallback, since LRCLIB may find synced ones.
 */
const resolve = (local: ReadonlyArray<LyricSet>, remote: Remote) => {
  const localSynced = bestSynced(local);

  if (localSynced !== undefined) return chosen("synced", "file", local, localSynced);

  const found = remote.state === "found" ? remote.sets : [];
  const remoteSynced = bestSynced(found);

  if (remoteSynced !== undefined) {
    const answer = chosen("synced", "lrclib", found, remoteSynced);

    return remote.state === "found" && remote.shift !== null
      ? { ...answer, shift: remote.shift }
      : answer;
  }

  const pending = remote.state === "pending";
  const localPlain = bestPlain(local);

  if (localPlain !== undefined) {
    return pending
      ? { status: "pending" as const, fallback: presented(localPlain) }
      : chosen("plain", "file", local, localPlain);
  }

  const remotePlain = bestPlain(found);

  if (remotePlain !== undefined) return chosen("plain", "lrclib", found, remotePlain);

  if (remote.state === "instrumental") return { status: "instrumental" as const };

  return pending ? { status: "pending" as const, fallback: null } : { status: "none" as const };
};

/** The furthest an editor moves lyrics. */
const SHIFT_MAX_MS = 60_000;

export const { get, shift, status, configure, backfill } = register({
  get: async (ctx, { trackId }, caller) => {
    const track = await ctx.db.get(trackId);
    const reach = await reachOf(ctx.db, caller);

    if (track === null || !(await trackPlayer(ctx.db, reach)(track))) {
      return fail("not_found", "No such track");
    }

    const [local, lookup, answer] = await Promise.all([
      ctx.db
        .query("localLyrics")
        .withIndex("by_track", (q) => q.eq("trackId", track._id))
        .first(),
      lookupOf(track),
      ctx.db
        .query("lrclibLyrics")
        .withIndex("by_track", (q) => q.eq("trackId", track._id))
        .first(),
    ]);

    const current = lookup !== null && answer?.revision === lookup.revision ? answer.answer : null;

    const remote = async (): Promise<Remote> => {
      if (current?.status === "found") {
        const moves = shiftOf(answer);
        const { sets } = current;

        return {
          state: "found",
          sets: moves === null ? sets : sets.map((set) => moved(set, moves.ms)),
          shift: moves,
        };
      }

      if (current?.status === "instrumental") return { state: "instrumental" };

      // No answer yet, or a miss old enough to ask again: pending while a lookup is queued or
      // running for these tags. With lookups off it will not run, so it counts as no answer.
      const waiting =
        lookup !== null &&
        (await remoteLyricsOn(ctx.db)) &&
        (await activeJobFor(ctx.db, lookup)) !== null;

      return waiting ? { state: "pending" } : { state: "none" };
    };

    return resolve(local?.sets ?? [], await remote());
  },
  shift: async (ctx, { trackId, shiftMs }, caller) => {
    if (shiftMs !== null && !(Number.isInteger(shiftMs) && Math.abs(shiftMs) <= SHIFT_MAX_MS)) {
      return fail(
        "invalid_args",
        "Move lyrics by a whole number of milliseconds, a minute at most",
      );
    }

    const reach = await reachOf(ctx.db, caller);
    const { row: track } = await requireEditableTrack(ctx.db, reach, trackId);
    const lookup = await lookupOf(track);

    const row = await ctx.db
      .query("lrclibLyrics")
      .withIndex("by_track", (q) => q.eq("trackId", track._id))
      .first();

    if (row?.answer.status !== "found" || row.revision !== lookup?.revision) {
      return fail("conflict", "This song has no lyrics from LRCLIB to move");
    }

    await musicStore(ctx.db, meterFrom(NO_COST)).shiftLrclibLyrics(row, shiftMs ?? undefined);

    return null;
  },
  status: async (ctx, _args, caller) => {
    requireServer(caller, "configureLyrics");

    return { remote: await remoteLyricsOn(ctx.db) };
  },
  configure: async (ctx, { remote }, caller) => {
    requireServer(caller, "configureLyrics");

    await musicStore(ctx.db, meterFrom(NO_COST)).setRemoteLyrics(remote);
    // Off holds the kind, so no claim hands the server a lookup and no request reaches LRCLIB;
    // queued lookups stay and run when lookups are on again.
    await holdKind(ctx, "music.lyrics", !remote);

    return null;
  },
  backfill: async (ctx, _args, caller) => {
    requireServer(caller, "configureLyrics");

    if (!(await remoteLyricsOn(ctx.db))) {
      return fail(
        "conflict",
        "Lyrics lookups on LRCLIB are off. Turn them on with music.lyrics.configure first",
      );
    }

    const reach = await reachOf(ctx.db, caller);
    const walked = await walkMusicLibraries(ctx.db, reach, callBudget(reach));

    await startBackfill(ctx, walked.gates);

    // Libraries the call's budget could not list are found in scheduled steps, as the admin.
    if (!walked.complete) await discoverMore(ctx, caller.userId, walked.cursor);

    return { libraries: walked.gates.length };
  },
});
