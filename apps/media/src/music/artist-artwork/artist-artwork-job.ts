/**
 * The `music.artistArtwork` job on the core's worker protocol: fetches remote portrait and
 * widescreen cover banner artwork for one artist through the paced `ArtistArtworkClient`, saves
 * validated image bytes locally into ArtStore, and settles the lookup atomically via
 * `music/artistArtworkLookups:settle`. Every outbound request waits for a `proceed` answered in the
 * last `PROCEED_TTL`, so turning off remote lookups or changing the artist's catalog stops a running
 * lookup within seconds.
 */
import type { ArtistArtworkFound } from "@lar-media/contracts/models/music";
import { serverFunctions } from "@lar-media/contracts/server-functions";
import type { ArtistArtworkTry } from "@lar-media/contracts/server-functions";
import { Data, Effect, Option, Predicate } from "effect";

import * as CoreJobs from "../../core/core-jobs.ts";
import { JobFailed, Settled } from "../../core/core-jobs.ts";
import * as CoreSession from "../../core/core-session.ts";
import * as MediaConfig from "../../media-config.ts";
import { saveArt } from "../art-store.ts";
import * as MusicArt from "../music-art.ts";
import { ArtistArtworkClient, type ArtistArtworkLookupResult } from "./provider-client.ts";

/** `proceed` reads about 100 rows and a lookup sends about 15 requests, so they share its answer. */
const PROCEED_TTL = "5 seconds";

class LookupStopped extends Data.TaggedError("LookupStopped")<{
  readonly saved: "off" | "stale" | "satisfied";
}> {}

/** What a lookup settles as. Trouble that left a slot empty has the core ask again for that slot. */
const tryOf = (
  found: ArtistArtworkFound,
  trouble: ArtistArtworkLookupResult["trouble"],
): ArtistArtworkTry => {
  if (trouble === null) return { outcome: "answered", found };

  const error = trouble.message;

  return Predicate.isTagged(trouble, "ArtistArtworkUnavailable")
    ? { outcome: "unavailable", error, pauseMs: Math.ceil(trouble.pauseMs), found }
    : { outcome: "failed", error, found };
};

/** The `music.artistArtwork` handler, running in the server's `music.artwork` pool. */
export const handler = Effect.gen(function* () {
  const session = yield* CoreSession.Service;
  const client = yield* ArtistArtworkClient;
  const config = yield* MediaConfig.Service;
  const art = yield* MusicArt.Service;

  return CoreJobs.handler({
    kind: "music.artistArtwork",
    run: Effect.fn("ArtistArtworkJob.run")(function* (job) {
      const proceed = yield* session
        .call(serverFunctions.musicArtistArtworkProceed, { lease: job.lease })
        .pipe(
          CoreJobs.retried,
          Effect.flatMap(CoreJobs.held),
          Effect.flatMap((answer) =>
            answer.next === "ask"
              ? Effect.succeed(answer.target)
              : Effect.fail(new LookupStopped({ saved: answer.next })),
          ),
          Effect.cachedWithTTL(PROCEED_TTL),
        );

      const settle = (result: ArtistArtworkTry) =>
        session
          .call(serverFunctions.musicArtistArtworkSettle, { lease: job.lease, result })
          .pipe(CoreJobs.retried, Effect.flatMap(CoreJobs.held));

      return yield* Effect.gen(function* () {
        const target = yield* proceed;
        const { portrait, cover, trouble } = yield* client.lookup(target, Effect.asVoid(proceed));

        if (trouble !== null) {
          yield* Effect.logWarning("ArtistArtworkJob.provider_trouble", trouble);
        }

        const save = (image: typeof portrait) =>
          image === null
            ? Effect.succeed(null)
            : saveArt(config.dataDir, image.bytes).pipe(
                Effect.map(Option.map((hash) => ({ hash, provider: image.provider }))),
                Effect.map(Option.getOrNull),
              );

        const found = { portrait: yield* save(portrait), cover: yield* save(cover) };
        const settled = yield* settle(tryOf(found, trouble));

        yield* MusicArt.release(art, settled.released);

        return new Settled({ outcome: settled.saved });
      }).pipe(
        Effect.catchTags({
          LookupStopped: ({ saved }) =>
            Effect.logInfo("ArtistArtworkJob.stopped", { saved }).pipe(
              Effect.as(new Settled({ outcome: saved })),
            ),
          FileError: (error) => Effect.fail(new JobFailed({ message: error.message, retry: true })),
        }),
      );
    }),
  });
});
