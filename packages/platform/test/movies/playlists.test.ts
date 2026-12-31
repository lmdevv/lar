import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { api } from "../../convex/_generated/api";
import { member } from "../devices";
import { refusal } from "../sign-in";
import { coreStackFromEnvFile } from "../stack-env";
import { episodeFile, scannedTitle } from "./scanned";
import { finishJob } from "./catalog";
import { scanInto, seasonOf, shelfOf, titleIn } from "./shelf";

const stack = coreStackFromEnvFile();

const paginationOpts = { cursor: null, numItems: 25 };

const playlists = api.movies.playlists;

describe.skipIf(stack === undefined)("video playlists", { timeout: 180_000 }, () => {
  it("expands seasons in numeric order and stops after an episode even when the show continues", async () => {
    if (stack === undefined) return;
    const owner = await member(stack, "playlist", "admin");
    const client = owner.signedIn.client;
    const show = scannedTitle("show", "nfo:tide", "Tide", 7);

    const library = await scanInto(stack, owner, "Seasons", (root) => [
      episodeFile(join(root, "s2e10.mp4"), show, 2, 10),
      episodeFile(join(root, "s2e2.mp4"), show, 2, 2),
      episodeFile(join(root, "s1e1.mp4"), show, 1, 1),
      episodeFile(join(root, "s1e2.mp4"), show, 1, 2),
    ]);

    await finishJob(stack, library.lease);
    const titleId = library.files[0]?.titleId;

    if (titleId === undefined) throw new Error("Missing show");
    const target = await client.mutation(playlists.create, { name: "Seasons" });
    await client.mutation(playlists.add, { ...target, titleId, seasonNumber: 2 });
    await client.mutation(playlists.add, { ...target, titleId });
    const rows = (await client.query(playlists.items, { ...target, paginationOpts })).page;
    expect(rows.map((row) => row.video?.name.split(" · ")[1])).toEqual([
      "S2 E2",
      "S2 E10",
      "S1 E1",
      "S1 E2",
      "S2 E2",
      "S2 E10",
    ]);
    const first = rows[2]?.video?.episodeId;

    if (first == null) throw new Error("Missing episode");
    await client.mutation(playlists.add, { ...target, titleId, episodeId: first });

    const page = await client.query(playlists.items, {
      ...target,
      paginationOpts: { cursor: "6", numItems: 1 },
    });

    const last = page.page[0];

    if (last === undefined) throw new Error("Missing final episode");
    expect(last.video?.episodeId).toBe(first);
    expect(await client.query(api.movies.titles.nextEpisode, { episodeId: first })).not.toBeNull();
    expect(
      (await client.query(playlists.following, { itemId: last.itemId, paginationOpts })).page,
    ).toEqual([]);
    await client.mutation(playlists.remove, target);
  });

  it("keeps entry access separate from sharing, follows edits, and stops at the end", async () => {
    if (stack === undefined) return;
    const shelf = await shelfOf(stack, `vp-${Math.random().toString(36).slice(2, 8)}`);
    const owner = shelf.owner.signedIn.client;
    const viewer = shelf.aiko.signedIn.client;
    const collaborator = shelf.mateo.signedIn.client;
    const outsider = shelf.outsider.signedIn.client;
    const show = titleIn(shelf, "Pioneer One");
    const movie = titleIn(shelf, "Sintel");
    const episodes = await seasonOf(owner, show, 1);
    const target = await owner.mutation(playlists.create, { name: "Double bill" });
    const args = { ...target, paginationOpts };
    expect(await refusal(outsider.query(playlists.items, args))).toBe("not_found");
    await owner.mutation(playlists.update, {
      ...target,
      name: "Festival",
      description: "Film and TV",
    });
    await owner.mutation(playlists.add, { ...target, titleId: movie });
    await owner.mutation(playlists.add, { ...target, titleId: show, seasonNumber: 1 });
    await owner.mutation(playlists.add, { ...target, titleId: show });
    const result = await owner.query(playlists.items, args);
    const [film, first] = result.page;

    if (film === undefined || first === undefined) throw new Error("Missing playlist entries");
    expect(result.page.map((row) => row.video?.episodeId)).toEqual([
      null,
      ...episodes.map((e) => e.id),
      ...episodes.map((e) => e.id),
    ]);
    await owner.mutation(playlists.visibility, { ...target, household: true });
    expect(
      (await outsider.query(playlists.items, args)).page.every((row) => row.video === null),
    ).toBe(true);
    expect(
      (await outsider.query(playlists.following, { itemId: film.itemId, paginationOpts })).page,
    ).toEqual([]);
    await owner.mutation(api.core.permissions.grants.set, {
      resource: { type: "library", id: shelf.films },
      principal: { kind: "user", userId: shelf.outsider.userId },
      level: "view",
    });
    await owner.mutation(playlists.add, { ...target, titleId: movie });
    const filmsOnly = await outsider.query(playlists.items, args);
    expect(filmsOnly.page[1]).toEqual({ itemId: first.itemId, video: null });
    const tail = filmsOnly.page.at(-1);

    if (tail === undefined) throw new Error("Missing second movie");

    const following = await outsider.query(playlists.following, {
      itemId: film.itemId,
      paginationOpts,
    });

    expect(following.page).toEqual([tail]);
    expect(tail.video?.titleId).toBe(movie);
    await owner.mutation(playlists.removeItem, { ...target, itemId: tail.itemId });
    await owner.mutation(playlists.share, { ...target, userId: shelf.aiko.userId, role: "viewer" });
    await owner.mutation(playlists.share, {
      ...target,
      userId: shelf.mateo.userId,
      role: "collaborator",
    });
    const restricted = shelf.kid.signedIn.client;
    expect((await restricted.query(playlists.items, args)).page[0]?.video).toBeNull();
    await owner.mutation(playlists.visibility, { ...target, household: false });
    expect(await refusal(outsider.query(playlists.items, args))).toBe("not_found");
    const move = { ...target, itemId: first.itemId };
    expect(await refusal(viewer.mutation(playlists.moveItem, move))).toBe("forbidden");
    await collaborator.mutation(playlists.moveItem, move);
    expect(await refusal(collaborator.mutation(playlists.remove, target))).toBe("forbidden");
    expect(
      (await viewer.query(playlists.following, { itemId: first.itemId, paginationOpts })).page[0],
    ).toEqual(film);
    const last = result.page.at(-1);

    if (last === undefined) throw new Error("Missing last entry");
    expect(
      (await viewer.query(playlists.following, { itemId: last.itemId, paginationOpts })).page,
    ).toEqual([]);
    await collaborator.mutation(playlists.removeItem, { ...target, itemId: film.itemId });
    await owner.mutation(playlists.unshare, { ...target, userId: shelf.mateo.userId });
    expect(await refusal(collaborator.mutation(playlists.moveItem, move))).toBe("not_found");
    expect(
      await refusal(
        collaborator.query(playlists.following, { itemId: first.itemId, paginationOpts }),
      ),
    ).toBe("not_found");
    await owner.mutation(playlists.remove, target);
    expect(await refusal(viewer.query(playlists.items, args))).toBe("not_found");
    expect((await seasonOf(owner, show, 1)).length).toBe(episodes.length);
  });
});
