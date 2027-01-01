import { createHash } from "node:crypto";
import { join } from "node:path";

import type { FunctionArgs } from "convex/server";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { member } from "../devices";
import type { Member } from "../devices";
import { share } from "../probe";
import { runServer } from "../service";
import { refusal } from "../sign-in";
import { coreStackFromEnvFile } from "../stack-env";
import type { CoreStack } from "../stack-env";
import {
  answer,
  cancelQueued,
  claimJob,
  claimNext,
  finishJob,
  type Lease,
  moviesLibrary,
  upsert,
} from "./catalog";
import { movieFile } from "./scanned";

const stack = coreStackFromEnvFile();

const DOWNLOAD = {
  id: `d${"0123456789abcdef".repeat(2)}`,
  providerId: 42,
  language: "en",
  title: "Film.1080p",
  hearingImpaired: false,
};

const SIDECAR = `x${createHash("sha256").update("Film.fr.srt").digest("hex").slice(0, 12)}`;

const MAP = [{ fromMs: 0, rate: 1, offsetMs: 2000 }];

const Timings = Schema.NullOr(
  Schema.Struct({
    timings: Schema.Array(Schema.Struct({ trackId: Schema.String, source: Schema.String })),
  }),
);

type Found = FunctionArgs<typeof api.movies.subtitleTiming.record>["result"];

const moved: Found = { source: "100:1", outcome: "moved", evidence: "audio", map: MAP };

/** Keeps `result` for the held check, and ends it. */
const record = async (core: CoreStack, lease: Lease, result: Found) => {
  const saved = await runServer(
    core,
    api.movies.subtitleTiming.record,
    { lease, result },
    answer(Schema.Literals(["saved", "stale"])),
  );

  await finishJob(core, lease);

  return saved;
};

const change = (
  core: CoreStack,
  who: Member,
  fileId: Id<"mediaFiles">,
  trackId: string,
  to: "check" | "synced" | "original",
) =>
  runServer(
    core,
    api.movies.subtitleTiming.change,
    { sessionId: who.sessionId, fileId, trackId, to },
    Schema.Null,
  );

const applied = async (core: CoreStack, fileId: Id<"mediaFiles">) => {
  const file = await runServer(core, api.movies.files.resolveFile, { fileId }, Timings);

  return file?.timings.map(({ trackId }) => trackId);
};

describe.skipIf(stack === undefined)("subtitle timings", { timeout: 180_000 }, () => {
  it("times an added subtitle, lets an editor switch it, and drops it with the video", async () => {
    if (stack === undefined) return;

    const admin = await member(stack, "timing-admin", "admin");
    const viewer = await member(stack, "timing-viewer");
    const { libraryId, roots, scanJobId } = await moviesLibrary(admin, "Timed subtitles");

    await share(admin, libraryId, { kind: "user", userId: viewer.userId }, "view");

    const path = join(roots[0] ?? "", "Film.mkv");
    const scan = await claimJob(stack, "movies.scan", scanJobId);

    const scanned = (sizeBytes: number) => {
      const item = movieFile(path, sizeBytes);

      item.file.externalSubtitles = [
        { fileName: "Film.fr.srt", codec: "srt", language: "fr", forced: false },
      ];

      return item;
    };

    const landed = await upsert(stack, scan, [scanned(10)]);
    const file = landed.outcome === "held" ? landed.value.files[0] : undefined;

    if (file === undefined) throw new Error("Missing scanned movie");

    const { fileId, titleId } = file;

    const shown = async (who = admin) => {
      const { tracks, sidecars } = await who.signedIn.client.query(api.movies.files.subtitles, {
        fileId,
      });

      return [...tracks, ...sidecars].map(({ id, timing }) => [id, timing?.state ?? null]);
    };

    await cancelQueued(stack, "movies.subtitles");

    // A subtitle beside the video is checked only when asked; a downloaded one at once.
    await runServer(
      stack,
      api.movies.files.changeSubtitle,
      { sessionId: admin.sessionId, fileId, titleId, episodeId: null, change: DOWNLOAD },
      Schema.Unknown,
    );
    expect(await shown()).toEqual([
      [DOWNLOAD.id, "pending"],
      [SIDECAR, null],
    ]);

    const first = await claimNext(stack, "movies.subtitles");

    expect(await record(stack, first, moved)).toEqual({ outcome: "held", value: "saved" });
    expect(await shown(viewer)).toEqual([
      [DOWNLOAD.id, "synced"],
      [SIDECAR, null],
    ]);
    expect(await applied(stack, fileId)).toEqual([DOWNLOAD.id]);

    await change(stack, admin, fileId, DOWNLOAD.id, "original");
    expect(await applied(stack, fileId)).toEqual([]);
    expect(await shown()).toContainEqual([DOWNLOAD.id, "original"]);

    await change(stack, admin, fileId, DOWNLOAD.id, "synced");
    expect(await applied(stack, fileId)).toEqual([DOWNLOAD.id]);

    expect(await refusal(change(stack, viewer, fileId, DOWNLOAD.id, "original"))).toBe("forbidden");
    expect(await refusal(change(stack, admin, fileId, SIDECAR, "synced"))).toBe("conflict");
    expect(await refusal(change(stack, admin, fileId, "x000000000000", "check"))).toBe("not_found");

    await change(stack, admin, fileId, SIDECAR, "check");

    const second = await claimNext(stack, "movies.subtitles");

    await record(stack, second, { source: "5:5", outcome: "unproven", evidence: null, map: [] });
    expect(await shown()).toEqual([
      [DOWNLOAD.id, "synced"],
      [SIDECAR, "unproven"],
    ]);
    expect(await applied(stack, fileId)).toEqual([DOWNLOAD.id]);

    // Another video at the path ends both timings and checks the downloaded one again.
    await change(stack, admin, fileId, DOWNLOAD.id, "original");
    await change(stack, admin, fileId, SIDECAR, "check");

    const late = await claimNext(stack, "movies.subtitles");

    await upsert(stack, scan, [scanned(20)]);
    expect(await applied(stack, fileId)).toEqual([]);
    expect(await record(stack, late, moved)).toEqual({ outcome: "held", value: "stale" });
    expect(await shown()).toEqual([
      [DOWNLOAD.id, "pending"],
      [SIDECAR, null],
    ]);

    // Recording a new sync for the replaced video revision starts with synced active, not stale original.
    const replaced = await claimNext(stack, "movies.subtitles");

    expect(
      await refusal(
        record(stack, replaced, {
          ...moved,
          map: [{ fromMs: 0, rate: 1, offsetMs: 400_000 }],
        }),
      ),
    ).toBe("invalid_args");
    expect(await record(stack, replaced, moved)).toEqual({ outcome: "held", value: "saved" });
    expect(await shown()).toEqual([
      [DOWNLOAD.id, "synced"],
      [SIDECAR, null],
    ]);
    expect(await applied(stack, fileId)).toEqual([DOWNLOAD.id]);

    await finishJob(stack, scan);
    await cancelQueued(stack, "movies.subtitles");
  });
});
