import { visibleSegment } from "@lar-media/contracts/segments";
import { v } from "convex/values";

import type { Doc } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import { leaseAnswer, withJobLease } from "../core/jobs/held";
import { lease } from "../core/jobs/model";
import { fail } from "../core/lib/errors";
import { serverMutation, serverQuery } from "../core/lib/serverFacing";
import {
  acceptsRevision,
  episodeRevision,
  queueSegmentAnalysis,
  segmentRevision,
} from "./segmentState";
import { writeDetectedSegments } from "./segmentStorage";
import { mediaSegment, nullable } from "./validators";

// Each direction reads at most 20 episodes, with at most 4 file versions per episode.
const MAX_PEERS = 20;

const MAX_VERSIONS = 4;

const input = v.object({
  fileId: v.id("mediaFiles"),
  sizeBytes: v.number(),
  modifiedAtMs: v.number(),
  durationMs: v.number(),
  episode: v.boolean(),
  seasonKey: v.optional(v.string()),
  seed: v.boolean(),
  stingerHint: v.optional(v.boolean()),
  segments: v.array(mediaSegment),
  revision: v.string(),
});

const describe = (file: Doc<"mediaFiles">) => ({
  fileId: file._id,
  sizeBytes: file.sizeBytes,
  modifiedAtMs: file.mtimeMs,
  durationMs: file.probe.durationMs,
  episode: file.episodeId !== null,
  seed: file.segmentSeed === true,
  segments: file.segments ?? [],
  revision: episodeRevision(file),
});

const peersOf = async (db: DatabaseReader, file: Doc<"mediaFiles">) => {
  if (file.episodeId === null) return { seasonKey: undefined, peers: [] };

  const target = await db.get(file.episodeId);

  if (target === null) return { seasonKey: undefined, peers: [] };

  const nearby = (before: boolean) =>
    db
      .query("episodes")
      .withIndex("by_title_order", (q) => {
        const season = q.eq("titleId", target.titleId).eq("seasonNumber", target.seasonNumber);

        return before
          ? season.lt("episodeNumber", target.episodeNumber)
          : season.gt("episodeNumber", target.episodeNumber);
      })
      .order(before ? "desc" : "asc")
      .take(MAX_PEERS);

  const episodes = [...(await nearby(true)), ...(await nearby(false))].toSorted(
    (left, right) =>
      Math.abs(target.episodeNumber - left.episodeNumber) -
      Math.abs(target.episodeNumber - right.episodeNumber),
  );

  const files = await Promise.all(
    episodes.map(async (episode) => {
      const versions = await db
        .query("mediaFiles")
        .withIndex("by_episode", (q) => q.eq("episodeId", episode._id))
        .take(MAX_VERSIONS);

      const present = versions.filter(
        (version) => !version.missing && version.probe.durationMs > 0,
      );

      return present.find((version) => version.segmentSeed === true) ?? present[0];
    }),
  );

  return {
    seasonKey: String(target.seasonId),
    peers: files
      .flatMap((peer) => (peer === undefined ? [] : [describe(peer)]))
      .toSorted((left, right) => Number(right.seed) - Number(left.seed))
      .slice(0, MAX_PEERS),
  };
};

/** One file to read and the identities of cached fingerprints it can compare against. */
export const segmentInputs = serverMutation({
  args: { lease },
  returns: leaseAnswer(nullable(v.object({ target: input, peers: v.array(input) }))),
  handler: (ctx, { lease: held }) =>
    withJobLease(ctx, ["movies.segments"], held, async ({ payload }) => {
      const file = await ctx.db.get(payload.fileId);

      if (file === null || file.missing || !acceptsRevision(file, payload.revision)) {
        return { outcome: "held", value: null };
      }

      const title = file.episodeId === null ? await ctx.db.get(file.titleId) : null;

      const stingerHint =
        title?.tags?.some((tag) =>
          /^(?:during|after)creditsstinger$/iu.test(tag.replaceAll(/[ _-]/gu, "")),
        ) ?? false;

      const { seasonKey, peers } = await peersOf(ctx.db, file);

      const target =
        seasonKey === undefined
          ? { ...describe(file), stingerHint }
          : { ...describe(file), seasonKey, stingerHint };

      return { outcome: "held", value: { target, peers } };
    }),
});

/** Check every input again before committing any match, including peers that supplied a seed. */
export const recordSegments = serverMutation({
  args: {
    lease,
    segments: v.array(mediaSegment),
    peers: v.array(
      v.object({
        fileId: v.id("mediaFiles"),
        revision: v.string(),
        segments: nullable(v.array(mediaSegment)),
      }),
    ),
  },
  returns: leaseAnswer(v.union(v.literal("saved"), v.literal("stale"), v.literal("retry"))),
  handler: (ctx, { lease: held, segments, peers }) =>
    withJobLease(ctx, ["movies.segments"], held, async ({ payload }) => {
      if (peers.length > MAX_PEERS) fail("invalid_args", "Too many episodes for one comparison");

      const file = await ctx.db.get(payload.fileId);

      if (file === null || file.missing || !acceptsRevision(file, payload.revision)) {
        return { outcome: "held", value: "stale" as const };
      }

      const target = file.episodeId === null ? null : await ctx.db.get(file.episodeId);

      const checked = await Promise.all(
        peers.map(async (peer) => {
          const row = await ctx.db.get(peer.fileId);

          if (row === null || row.missing || episodeRevision(row) !== peer.revision) return null;

          const episode = row.episodeId === null ? null : await ctx.db.get(row.episodeId);

          if (
            target === null ||
            episode === null ||
            episode.seasonId !== target.seasonId ||
            episode._id === target._id ||
            row.libraryId !== file.libraryId
          ) {
            fail("invalid_args", "Matches must be between different episodes of the same season");
          }

          return { row, segments: peer.segments };
        }),
      );

      if (checked.some((peer) => peer === null))
        return { outcome: "held", value: "retry" as const };

      const revision = segmentRevision(file);

      await writeDetectedSegments(ctx.db, file, segments, revision);
      await Promise.all(
        checked.map(async (peer) => {
          if (peer === null || peer.segments === null) return;

          const intros = peer.segments.filter((segment) => segment.kind === "intro");

          if (intros.length > 0) await writeDetectedSegments(ctx.db, peer.row, intros, undefined);

          // Only the peer's own job can check its subtitles for a scene
          // inside an ending song. A recheck must not spawn more rechecks.
          if (
            file.segmentRevision !== revision &&
            peer.segments.some((s) => s.kind === "credits" && visibleSegment(s)) &&
            !(peer.row.segments ?? []).some((s) => s.kind === "credits" && visibleSegment(s))
          )
            await queueSegmentAnalysis(ctx, peer.row, true);
        }),
      );

      return { outcome: "held", value: "saved" as const };
    }),
});

/** Keep disk fingerprints only for files the catalog still has at that size and change time. */
export const liveFingerprints = serverQuery({
  args: {
    entries: v.array(
      v.object({ fileId: v.string(), sizeBytes: v.number(), modifiedAtMs: v.number() }),
    ),
  },
  returns: v.array(v.string()),
  handler: async (ctx, { entries }) => {
    if (entries.length > 100) fail("invalid_args", "Ask about at most 100 fingerprints per call");

    const live = await Promise.all(
      entries.map(async (entry) => {
        const id = ctx.db.normalizeId("mediaFiles", entry.fileId);
        const file = id === null ? null : await ctx.db.get(id);

        return file !== null &&
          !file.missing &&
          file.sizeBytes === entry.sizeBytes &&
          file.mtimeMs === entry.modifiedAtMs
          ? [entry.fileId]
          : [];
      }),
    );

    return live.flat();
  },
});
