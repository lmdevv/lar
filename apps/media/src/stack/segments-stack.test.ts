import { join } from "node:path";

import { Effect, Exit, Option, Scope } from "effect";
import { expect, it } from "vitest";

import { makeWorkDir, removeDir } from "../testing/core-host.ts";
import {
  core,
  eventually,
  issueServiceKey,
  personIn,
  startCoreServer,
} from "../testing/core-stack.ts";
import { chromaprintAvailable, generateIntroSeason } from "../testing/fixture-library.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(effect);

it.skipIf(core === undefined || !(await chromaprintAvailable()))(
  "publishes a matched intro at each episode's own offset through a scan and playback",
  async () => {
    const scope = await run(Scope.make());
    const dir = await makeWorkDir("media-segments-");
    const root = join(dir, "shows");

    try {
      await generateIntroSeason(root);
      const { platform } = await personIn(scope, "admin", "segment-scan");

      await startCoreServer(scope, {
        serviceKey: await issueServiceKey(),
        libraryRoot: root,
        workDir: join(dir, "server"),
        env: { FFMPEG_PATH: process.env["FFMPEG_PATH"] ?? "ffmpeg" },
      });

      const { libraryId } = await run(
        platform.core.libraries.create({
          name: "Opening songs",
          kind: "movies",
          folders: [root],
        }),
      );

      try {
        const paginationOpts = { numItems: 10, cursor: null };

        const titleId = await eventually(
          "the show to appear",
          async () => {
            const { page } = await run(platform.movies.titles.list({ libraryId, paginationOpts }));

            return Option.fromNullishOr(page[0]?.id);
          },
          60_000,
        );

        const episodes = await eventually(
          "the third episode to corroborate all three intros",
          async () => {
            const { page } = await run(
              platform.movies.segments.season({ titleId, seasonNumber: 1, paginationOpts }),
            );

            const ready =
              page.length === 3 &&
              page.every(
                (row) =>
                  row.files[0]?.segments.some(
                    (segment) =>
                      segment.source === "audio" &&
                      segment.kind === "intro" &&
                      segment.confidence >= 0.85,
                  ) === true,
              );

            return ready ? Option.some(page) : Option.none();
          },
          90_000,
        );

        await Promise.all(
          episodes.map(async ({ episodeId, episodeNumber }) => {
            const { file } = await run(platform.movies.play.start({ titleId, episodeId }));
            const intro = file.segments?.find((segment) => segment.kind === "intro");
            expect(file.probe.chapters).toEqual([]);
            expect(intro?.source).toBe("audio");
            expect(intro?.startMs).toBeCloseTo(episodeNumber * 4000, -2);
            expect(intro?.endMs).toBeCloseTo(episodeNumber * 4000 + 26_000, -2);
          }),
        );
      } finally {
        await run(platform.core.libraries.remove({ libraryId }));
      }
    } finally {
      await run(Scope.close(scope, Exit.void));
      await removeDir(dir);
    }
  },
  180_000,
);
