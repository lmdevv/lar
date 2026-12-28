import { makeFunctionReference } from "convex/server";
import { describe, expect, it } from "vitest";

import { api } from "../../convex/_generated/api";
import type { Doc, Id } from "../../convex/_generated/dataModel";
import { eventually } from "../core/jobs/driver";
import { member } from "../devices";
import type { Member } from "../devices";
import { share, unshare } from "../probe";
import { newestRows } from "../rows";
import { refusal, signInAs } from "../sign-in";
import { coreStackFromEnvFile } from "../stack-env";
import { explicitKid, musicShelf, onAlbum, trackAt } from "./shelf";

const stack = coreStackFromEnvFile();

const SONGS = [onAlbum("Rated", "Opening"), onAlbum("Rated", "Explicit", true)];

type Stars = Doc<"trackStars">["stars"];

const starsOf = async (who: Member, trackId: Id<"tracks">): Promise<Stars | null> =>
  (await who.signedIn.client.query(api.music.stars.get, { trackId })).stars;

const rate = (who: Member, trackId: Id<"tracks">, stars: Stars | null): Promise<null> =>
  who.signedIn.client.mutation(api.music.stars.set, { trackId, stars });

/** The stored ratings that name `id`, a person's or a song's. */
const rowsNaming = (id: string): ReadonlyArray<string> =>
  newestRows("trackStars", 500).filter((line) => line.includes(id));

describe.skipIf(stack === undefined)("music stars", { timeout: 240_000 }, () => {
  it("keeps a person's stars to themselves, apart from likes, until they clear them", async () => {
    if (stack === undefined) return;
    const [aiko, sam] = await Promise.all([member(stack, "aiko"), member(stack, "sam")]);
    const admin = await member(stack, "stars-admin", "admin");
    const shelf = await musicShelf(stack, [aiko, sam], SONGS, admin);
    const song = trackAt(shelf, 0);

    expect(await starsOf(aiko, song)).toBeNull();

    await rate(aiko, song, 4);
    await rate(sam, song, 1);

    expect(await starsOf(aiko, song)).toBe(4);
    expect(await starsOf(sam, song)).toBe(1);
    expect(await starsOf(admin, song)).toBeNull();

    await aiko.signedIn.client.mutation(api.music.likes.set, { trackId: song, liked: true });
    await rate(aiko, song, 2);
    await aiko.signedIn.client.mutation(api.music.likes.set, { trackId: song, liked: false });

    expect(await starsOf(aiko, song)).toBe(2);

    await aiko.signedIn.client.mutation(api.music.likes.set, { trackId: song, liked: true });
    await rate(aiko, song, null);
    await rate(aiko, song, null);

    expect(await starsOf(aiko, song)).toBeNull();
    expect((await aiko.signedIn.client.query(api.music.tracks.get, { trackId: song })).liked).toBe(
      true,
    );
    expect(await starsOf(sam, song)).toBe(1);
  });

  it("stores one rating when two devices rate a song at once", async () => {
    if (stack === undefined) return;
    const phone = await member(stack, "aiko");
    const laptop = { ...phone, signedIn: await signInAs(stack, phone.person) };
    const shelf = await musicShelf(stack, [phone], SONGS);
    const song = trackAt(shelf, 0);

    await Promise.all(
      ([1, 2, 3, 4, 5] as const).flatMap((stars) =>
        [phone, laptop].map((device) =>
          device.signedIn.client.mutation(
            api.music.stars.set,
            { trackId: song, stars },
            { skipQueue: true },
          ),
        ),
      ),
    );

    expect(rowsNaming(phone.userId)).toHaveLength(1);
    expect(await starsOf(phone, song)).toBe(await starsOf(laptop, song));
  });

  it("refuses anything but whole stars from 1 to 5, and keeps the rating there was", async () => {
    if (stack === undefined) return;
    const aiko = await member(stack, "aiko");
    const song = trackAt(await musicShelf(stack, [aiko], SONGS), 0);

    const setAnything = makeFunctionReference<
      "mutation",
      { readonly trackId: Id<"tracks">; readonly stars: number },
      null
    >("music/stars:set");

    await rate(aiko, song, 3);

    const refusals = await Promise.all(
      [0, -1, 6, 3.5].map((stars) =>
        refusal(aiko.signedIn.client.mutation(setAnything, { trackId: song, stars })),
      ),
    );

    for (const refused of refusals) expect(refused).toMatch(/ArgumentValidationError/u);

    expect(await starsOf(aiko, song)).toBe(3);
  });

  it("answers not_found for a song a person may not play, and shows the stars again with access", async () => {
    if (stack === undefined) return;
    const [aiko, stranger] = await Promise.all([member(stack, "aiko"), member(stack, "stranger")]);
    const kid = await explicitKid(stack, "kid");
    const shelf = await musicShelf(stack, [aiko, kid], SONGS);
    const { libraryId } = shelf.library;
    const song = trackAt(shelf, 0);
    const explicit = trackAt(shelf, 1);

    expect(await refusal(rate(stranger, song, 5))).toBe("not_found");
    expect(await refusal(starsOf(stranger, song))).toBe("not_found");
    expect(await refusal(rate(kid, explicit, 5))).toBe("not_found");
    expect(await refusal(rate(kid, song, 5))).toBe("accepted");

    await rate(aiko, song, 5);
    await rate(aiko, explicit, 1);
    await unshare(shelf.manager, libraryId, { kind: "user", userId: aiko.userId });

    expect(await refusal(starsOf(aiko, song))).toBe("not_found");
    expect(await refusal(rate(aiko, song, 2))).toBe("not_found");
    expect(await refusal(rate(aiko, explicit, null))).toBe("accepted");

    await share(shelf.manager, libraryId, { kind: "user", userId: aiko.userId }, "view");

    expect(await starsOf(aiko, song)).toBe(5);
    expect(await starsOf(aiko, explicit)).toBeNull();
  });

  it("deletes a removed library's stars and keeps those of another library", async () => {
    if (stack === undefined) return;
    const admin = await member(stack, "stars-purge", "admin");
    const aiko = await member(stack, "aiko");
    const gone = await musicShelf(stack, [aiko], SONGS, admin);
    const kept = trackAt(await musicShelf(stack, [aiko], [onAlbum("Kept", "Stays")]), 0);

    await Promise.all([
      rate(aiko, trackAt(gone, 0), 4),
      rate(aiko, trackAt(gone, 1), 2),
      rate(admin, trackAt(gone, 0), 1),
      rate(aiko, kept, 3),
    ]);

    expect(rowsNaming(trackAt(gone, 0))).toHaveLength(2);

    await admin.signedIn.client.mutation(api.core.libraries.remove, {
      libraryId: gone.library.libraryId,
    });

    await eventually(
      "the purge to delete the stars",
      async () => (rowsNaming(aiko.userId).length === 1 ? true : null),
      60_000,
    );

    expect(rowsNaming(admin.userId)).toHaveLength(0);
    expect(await starsOf(aiko, kept)).toBe(3);
  });
});
