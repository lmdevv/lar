import {
  applyLyricTimingTransform,
  isIdentityTimingTransform,
  timingTransformProblem,
} from "@lar-media/contracts/timing-transform";
import type { TimingTransform } from "@lar-media/contracts/timing-transform";

import { register } from "../../commands/music/lyrics";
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

/** A stored lyric set as the music commands answer it, with any active timing transform applied. */
const presented = (set: LyricSet, timing?: TimingTransform) => ({
  kind: set.kind,
  lang: set.lang,
  origin: originOf(set.origin),
  body:
    "lines" in set.body
      ? { type: "synced" as const, lines: applyLyricTimingTransform(set.body.lines, timing) }
      : { type: "plain" as const, text: set.body.text },
});

/** The chosen set from `source`, with every other set from the same source in `extras`. */
const chosenSynced = (
  source: "file" | "lrclib",
  sets: ReadonlyArray<LyricSet>,
  main: LyricSet,
  timing?: TimingTransform,
) => {
  const base = {
    status: "synced" as const,
    source,
    main: presented(main, timing),
    extras: sets.flatMap((set) => (set === main ? [] : [presented(set, timing)])),
  };

  return timing === undefined || isIdentityTimingTransform(timing) ? base : { ...base, timing };
};

const chosenPlain = (source: "file" | "lrclib", sets: ReadonlyArray<LyricSet>, main: LyricSet) => ({
  status: "plain" as const,
  source,
  main: presented(main),
  extras: sets.flatMap((set) => (set === main ? [] : [presented(set)])),
});

/** What LRCLIB is known to hold for the song now. */
export type RemoteLyrics =
  | { readonly state: "none" }
  | { readonly state: "pending" }
  | { readonly state: "instrumental" }
  | { readonly state: "found"; readonly sets: ReadonlyArray<LyricSet> };

/**
 * The lyrics to show: the song's synced lyrics, then LRCLIB's synced lyrics, then the song's plain
 * lyrics, then LRCLIB's plain lyrics; the song's own lyrics also beat an LRCLIB instrumental
 * answer. Among one source's sets, a file beside the song beats a tag inside it, and word timing
 * beats line timing; among sets still equal, the first. While a lookup is pending, the song's plain
 * lyrics show as its fallback, since LRCLIB may find synced ones. Any active timing transform is
 * applied non-destructively to every synced line and word.
 */
export const resolveLyrics = (
  local: ReadonlyArray<LyricSet>,
  remote: RemoteLyrics,
  timing?: TimingTransform,
) => {
  const localSynced = bestSynced(local);

  if (localSynced !== undefined) return chosenSynced("file", local, localSynced, timing);

  const found = remote.state === "found" ? remote.sets : [];
  const remoteSynced = bestSynced(found);

  if (remoteSynced !== undefined) return chosenSynced("lrclib", found, remoteSynced, timing);

  const pending = remote.state === "pending";
  const localPlain = bestPlain(local);

  if (localPlain !== undefined) {
    return pending
      ? { status: "pending" as const, fallback: presented(localPlain) }
      : chosenPlain("file", local, localPlain);
  }

  const remotePlain = bestPlain(found);

  if (remotePlain !== undefined) return chosenPlain("lrclib", found, remotePlain);

  if (remote.state === "instrumental") return { status: "instrumental" as const };

  return pending ? { status: "pending" as const, fallback: null } : { status: "none" as const };
};

export const { get, setTiming, status, configure, backfill } = register({
  get: async (ctx, { trackId }, caller) => {
    const track = await ctx.db.get(trackId);
    const reach = await reachOf(ctx.db, caller);

    if (track === null || !(await trackPlayer(ctx.db, reach)(track))) {
      return fail("not_found", "No such track");
    }

    const [local, lookup, answer, timingRow] = await Promise.all([
      ctx.db
        .query("localLyrics")
        .withIndex("by_track", (q) => q.eq("trackId", track._id))
        .first(),
      lookupOf(track),
      ctx.db
        .query("lrclibLyrics")
        .withIndex("by_track", (q) => q.eq("trackId", track._id))
        .first(),
      ctx.db
        .query("lyricTimings")
        .withIndex("by_track", (q) => q.eq("trackId", track._id))
        .first(),
    ]);

    const current = lookup !== null && answer?.revision === lookup.revision ? answer.answer : null;

    const remote = async (): Promise<RemoteLyrics> => {
      if (current?.status === "found") return { state: "found", sets: current.sets };

      if (current?.status === "instrumental") return { state: "instrumental" };

      // No answer yet, or a miss old enough to ask again: pending while a lookup is queued or
      // running for these tags. With lookups off it will not run, so it counts as no answer.
      const waiting =
        lookup !== null &&
        (await remoteLyricsOn(ctx.db)) &&
        (await activeJobFor(ctx.db, lookup)) !== null;

      return waiting ? { state: "pending" } : { state: "none" };
    };

    return resolveLyrics(local?.sets ?? [], await remote(), timingRow?.timing);
  },
  setTiming: async (ctx, { trackId, offsetMs, rateScale, reset }, caller) => {
    const reach = await reachOf(ctx.db, caller);
    const { row: track } = await requireEditableTrack(ctx.db, reach, trackId);
    const store = musicStore(ctx.db, meterFrom(NO_COST));

    if (reset === true) {
      if (offsetMs !== undefined || rateScale !== undefined) {
        return fail("invalid_args", "Cannot combine reset with offsetMs or rateScale");
      }

      await store.setLyricTiming(track._id, null);

      return null;
    }

    if (offsetMs === undefined && rateScale === undefined) {
      return fail("invalid_args", "Provide offsetMs, rateScale, or reset: true");
    }

    const timing: TimingTransform =
      rateScale === undefined
        ? { offsetMs: offsetMs ?? 0, source: "manual" }
        : { offsetMs: offsetMs ?? 0, rateScale, source: "manual" };

    const problem = timingTransformProblem(timing);

    if (problem !== null) return fail("invalid_args", problem);

    if (isIdentityTimingTransform(timing)) {
      await store.setLyricTiming(track._id, null);

      return null;
    }

    await store.setLyricTiming(track._id, timing);

    return timing;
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
