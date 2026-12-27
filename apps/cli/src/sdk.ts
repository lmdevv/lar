import { createPlatformWithStorage } from "@lar-media/sdk/effect";
import { createMediaServer } from "@lar-media/sdk/promise";
import type { MediaServer, PlatformSdk } from "@lar-media/sdk/promise";
import { Effect, Option, Redacted } from "effect";

import { NotLoggedIn } from "./cli-errors";
import { resolveTarget, sessionOptions } from "./config";

type Lar = Pick<PlatformSdk, "core" | "movies" | "music" | "photos"> & {
  readonly media: Pick<MediaServer, "run">;
};

export const withLar = async <A>(run: (lar: Lar) => Promise<A>): Promise<A> => {
  const target = await Effect.runPromise(resolveTarget(Option.none()));
  const options = await Effect.runPromise(sessionOptions(target));
  const client = createPlatformWithStorage(options);

  try {
    if (Option.isSome(target.apiKey)) {
      await client.session.signInWithApiKey(Redacted.value(target.apiKey.value));
    } else if ((await client.session.status()) !== "signedIn") {
      throw new NotLoggedIn({ message: `Not signed in to ${options.url}. Run lar auth login.` });
    }

    const { core, movies, music, photos } = client;

    const { run: mediaRun } = createMediaServer({
      url: options.mediaUrl,
      session: client.session,
    });

    try {
      return await run({ core, movies, music, photos, media: { run: mediaRun } });
    } finally {
      if (Option.isSome(target.apiKey)) await client.session.signOut();
    }
  } finally {
    await client.dispose();
  }
};
