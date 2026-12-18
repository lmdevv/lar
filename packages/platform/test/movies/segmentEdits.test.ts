import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { api } from "../../convex/_generated/api";
import { member } from "../devices";
import { share } from "../probe";
import { refusal } from "../sign-in";
import { coreStackFromEnvFile } from "../stack-env";
import { finishJob, upsert } from "./catalog";
import { episodeFile, movieFile, scannedTitle } from "./scanned";
import { scanInto } from "./shelf";

const stack = coreStackFromEnvFile();

const intro = { kind: "intro", startMs: 2_000, endMs: 12_000 } as const;

const commands = api.movies.segments;

const film = (path: string, size = 1) => {
  const item = movieFile(path, size, 1, undefined, true);
  item.file.probe = {
    ...item.file.probe,
    chapters: [{ title: "Intro", startMs: 0, endMs: 10_000 }],
  };

  return item;
};

describe.skipIf(stack === undefined)(
  "movie and episode segment edits",
  { timeout: 120_000 },
  () => {
    it("checks grants, rejects stale edits and keeps a rejected chapter out on rescan", async () => {
      if (stack === undefined) return;

      const owner = await member(stack, "film-editor", "admin");
      const viewer = await member(stack, "film-viewer");
      const client = owner.signedIn.client;
      const other = viewer.signedIn.client;

      const { files, libraryId, lease } = await scanInto(stack, owner, "Films", (root) => [
        film(join(root, "Film.mkv")),
      ]);

      const [file] = files;

      if (file === undefined) throw new Error("No movie file");

      const { fileId, titleId } = file;
      const initial = await client.query(commands.get, { fileId });
      const suppressed = [{ kind: "intro" as const, startMs: 0, endMs: 10_000 }];
      const args = { fileId, revision: initial.revision, segments: [], suppressed };

      expect(initial.segments).toMatchObject([{ kind: "intro", source: "chapter" }]);
      expect(await refusal(other.query(commands.get, { fileId }))).toBe("not_found");
      expect(await refusal(other.mutation(commands.edit, args))).toBe("not_found");

      await share(owner, libraryId, { kind: "user", userId: viewer.userId }, "view");

      expect(await other.query(commands.canEdit, { titleId })).toBe(false);
      expect(await refusal(other.mutation(commands.edit, args))).toBe("forbidden");
      expect(
        await refusal(client.mutation(commands.edit, { ...args, segments: [intro], seed: true })),
      ).toBe("invalid_args");

      await client.mutation(commands.edit, args);
      expect(await refusal(client.mutation(commands.edit, args))).toBe("conflict");
      expect(await other.query(commands.get, { fileId })).toMatchObject({
        canEdit: false,
        suppressed: [],
        segments: [],
      });

      expect(await upsert(stack, lease, [film(file.path)])).toMatchObject({ outcome: "held" });

      const saved = await client.query(commands.get, { fileId });

      expect(saved).toMatchObject({ canEdit: true, suppressed, segments: [] });

      await client.mutation(commands.edit, { ...args, revision: saved.revision, suppressed: [] });

      const restored = await client.query(commands.get, { fileId });

      expect(restored.segments).toEqual(initial.segments);

      await client.mutation(commands.edit, { ...args, revision: restored.revision });

      const beforeReplacement = await client.query(commands.get, { fileId });

      expect(await upsert(stack, lease, [film(file.path, 2)])).toMatchObject({ outcome: "held" });
      expect(await client.query(commands.get, { fileId })).toMatchObject({
        suppressed: [],
        segments: [{ kind: "intro", source: "chapter" }],
      });
      expect(
        await refusal(
          client.mutation(commands.edit, { ...args, revision: beforeReplacement.revision }),
        ),
      ).toBe("conflict");

      await finishJob(stack, lease);
    });

    it("audits one season by episode and matches a corrected intro from just its selected cut", async () => {
      if (stack === undefined) return;

      const owner = await member(stack, "show-owner", "admin");
      const editor = await member(stack, "show-editor");
      const client = editor.signedIn.client;
      const show = scannedTitle("show", "nfo:segment-show", "Show");

      const { files, libraryId, lease } = await scanInto(stack, owner, "Shows", (root) => [
        episodeFile(join(root, "one.mkv"), show, 1, 1, true),
        episodeFile(join(root, "alternate.mkv"), show, 1, 1, true),
        episodeFile(join(root, "two.mkv"), show, 1, 2, true),
        episodeFile(join(root, "later.mkv"), show, 2, 1, true),
      ]);

      await finishJob(stack, lease);

      const file = files.find((entry) => entry.path.endsWith("/one.mkv"));

      if (file === undefined) throw new Error("No episode file");

      const { fileId, titleId } = file;

      const page = (cursor: string | null) =>
        client.query(commands.season, {
          titleId,
          seasonNumber: 1,
          paginationOpts: { numItems: 1, cursor },
        });

      await share(owner, libraryId, { kind: "user", userId: editor.userId }, "view");
      expect(await refusal(page(null))).toBe("forbidden");
      await share(owner, libraryId, { kind: "user", userId: editor.userId }, "edit");

      expect(await client.query(commands.canEdit, { titleId })).toBe(true);

      const { revision } = await client.query(commands.get, { fileId });
      const edit = { fileId, revision, suppressed: [] };
      const credits = { kind: "credits", startMs: 50_000, endMs: 60_000, final: true } as const;

      const invalidEdits = [
        { segments: [intro, { ...intro, startMs: 20_000, endMs: 30_000 }] },
        { segments: [intro, { ...credits, startMs: 11_000 }] },
        { segments: [{ ...credits, final: false }] },
        { segments: [{ ...credits, endMs: 59_000 }] },
        { segments: [{ ...intro, startMs: 0.5 }] },
        { segments: [{ ...intro, endMs: 4_000 }] },
        { segments: [], suppressed: [{ ...intro, endMs: 60_001 }] },
        { segments: [{ ...intro, endMs: 16_000 }], seed: true },
        { segments: [credits], seed: true },
      ];

      await Promise.all(
        invalidEdits.map(async (invalid) => {
          expect(await refusal(client.mutation(commands.edit, { ...edit, ...invalid }))).toBe(
            "invalid_args",
          );
        }),
      );

      await client.mutation(commands.edit, { ...edit, segments: [credits, intro], seed: true });

      const first = await page(null);
      const versions = first.page[0]?.files;

      expect(first.page).toMatchObject([{ episodeNumber: 1 }]);
      expect(versions).toHaveLength(2);
      expect(versions?.find((version) => version.fileId === fileId)).toMatchObject({
        seed: true,
        segments: [
          { ...intro, source: "manual", confidence: 1 },
          { ...credits, source: "manual", confidence: 1 },
        ],
      });
      expect(versions?.find((version) => version.fileId !== fileId)).toMatchObject({
        seed: false,
        segments: [],
      });
      expect(first.isDone).toBe(false);

      const second = await page(first.continueCursor);

      expect(second.page).toMatchObject([{ episodeNumber: 2 }]);

      if (!second.isDone) expect((await page(second.continueCursor)).page).toEqual([]);
    });
  },
);
