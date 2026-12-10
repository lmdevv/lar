import { describe, expect, it } from "vitest";

import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { eventually } from "../core/jobs/driver";
import { enroll, member } from "../devices";
import type { Member } from "../devices";
import { guestOf } from "../guests";
import { refusal, signIn, unique } from "../sign-in";
import { coreStackFromEnvFile } from "../stack-env";
import { allPages, explicitKid, musicShelf, onAlbum, trackAt } from "./shelf";

const stack = coreStackFromEnvFile();

/** The most heard time one start keeps: a day. */
const COUNT_CEILING_MS = 24 * 3_600_000;

const SONGS = [
  onAlbum("Listen One", "Opening"),
  onAlbum("Listen One", "Explicit", true),
  onAlbum("Listen Two", "Elsewhere"),
];

const likedIds = async (who: Member): Promise<ReadonlyArray<string>> =>
  (
    await allPages((cursor) =>
      who.signedIn.client.query(api.music.likes.list, { paginationOpts: { numItems: 2, cursor } }),
    )
  ).rows.map((track) => track.id);

/** The album of a song `who` may see, read from the song list. */
const albumOf = async (who: Member, trackId: Id<"tracks">): Promise<Id<"albums">> => {
  const { rows } = await allPages((cursor) =>
    who.signedIn.client.query(api.music.tracks.list, { paginationOpts: { numItems: 200, cursor } }),
  );

  const found = rows.find((track) => track.id === trackId);

  if (found === undefined) throw new Error(`${trackId} is not listed`);

  return found.albumId;
};

const listensOf = async (who: Member) =>
  (
    await allPages((cursor) =>
      who.signedIn.client.query(api.music.history.listens, {
        paginationOpts: { numItems: 2, cursor },
      }),
    )
  ).rows;

/** A start of `trackId` as a device sends it to `music.play.end`, by that device's clock. */
const startOf = (
  trackId: Id<"tracks">,
  playbackId: string | null,
  startedAt: number,
  fields: { readonly heardMs?: number; readonly endedAt?: number } = {},
) => ({
  trackId,
  playbackId,
  startedAt,
  endedAt: fields.endedAt ?? startedAt + 40_000,
  heardMs: fields.heardMs ?? 40_000,
  end: "skipped" as const,
  autoplay: false,
  session: false,
  utcOffsetMinutes: -300,
});

const historyOf = async (who: Member) =>
  (
    await allPages((cursor) =>
      who.signedIn.client.query(api.music.history.list, {
        paginationOpts: { numItems: 2, cursor },
      }),
    )
  ).rows;

describe.skipIf(stack === undefined)("music listening", { timeout: 240_000 }, () => {
  it("likes a song once across sessions, newest first, and unlikes it", async () => {
    if (stack === undefined) return;
    const aiko = await member(stack, "aiko");
    const shelf = await musicShelf(stack, [aiko], SONGS);
    const [opening, , elsewhere] = shelf.library.itemIds;

    if (opening === undefined || elsewhere === undefined) throw new Error("no songs");

    await aiko.signedIn.client.mutation(api.music.likes.set, { trackId: opening, liked: true });
    await aiko.signedIn.client.mutation(api.music.likes.set, { trackId: opening, liked: true });
    await aiko.signedIn.client.mutation(api.music.likes.set, { trackId: elsewhere, liked: true });

    expect(await likedIds(aiko)).toEqual([elsewhere, opening]);

    const listed = await aiko.signedIn.client.query(api.music.albums.tracks, {
      albumId: await albumOf(aiko, opening),
      paginationOpts: { numItems: 10, cursor: null },
    });

    expect(listed.page.find((track) => track.id === opening)?.liked).toBe(true);

    await aiko.signedIn.client.mutation(api.music.likes.set, { trackId: opening, liked: false });

    expect(await likedIds(aiko)).toEqual([elsewhere]);
  });

  it("records a play once per start, and offline plays once however often they are sent", async () => {
    if (stack === undefined) return;
    const aiko = await member(stack, "aiko");
    const shelf = await musicShelf(stack, [aiko], SONGS);
    const trackId = trackAt(shelf, 0);
    const started = await aiko.signedIn.client.mutation(api.music.play.start, { trackId });

    expect(started.trackId).toBe(trackId);
    expect(started.ticket.length).toBeGreaterThan(0);

    expect(
      await aiko.signedIn.client.mutation(api.music.play.report, {
        trackId,
        playbackId: started.playbackId,
      }),
    ).toEqual({ recorded: true });
    expect(
      await aiko.signedIn.client.mutation(api.music.play.report, {
        trackId,
        playbackId: started.playbackId,
      }),
    ).toEqual({ recorded: false });

    const now = Date.now();
    const plays = [{ trackId: trackAt(shelf, 2), playedAt: now - 60_000 }];

    // An app build that sends no clock offset sends its clock as it sent the call.
    expect(
      await aiko.signedIn.client.mutation(api.music.play.reportOffline, { plays, sentAt: now }),
    ).toEqual({ recorded: 1 });

    // One that measured its clock an hour behind the server's sends that, and its plays move by
    // exactly as much; the play sent before records once, by its time on the device's clock.
    const behind = [...plays, { trackId: trackAt(shelf, 2), playedAt: now - 3_630_000 }];

    expect(
      await aiko.signedIn.client.mutation(api.music.play.reportOffline, {
        plays: behind,
        clockOffsetMs: 3_600_000,
      }),
    ).toEqual({ recorded: 1 });
    expect(
      await aiko.signedIn.client.mutation(api.music.play.reportOffline, {
        plays: behind,
        clockOffsetMs: 3_600_000,
      }),
    ).toEqual({ recorded: 0 });

    expect(
      await Promise.all(
        [{}, { clockOffsetMs: 0.5 }, { sentAt: -1 }].map((clock) =>
          refusal(aiko.signedIn.client.mutation(api.music.play.reportOffline, { plays, ...clock })),
        ),
      ),
    ).toEqual(["invalid_args", "invalid_args", "invalid_args"]);

    const history = await historyOf(aiko);

    expect(history.map((entry) => entry.track.id)).toEqual([
      trackId,
      trackAt(shelf, 2),
      trackAt(shelf, 2),
    ]);
    expect(history[1]?.playedAt).toBe(now - 30_000);
  });

  it("records how a start ended once, its times moved onto the server's clock by the offset sent", async () => {
    if (stack === undefined) return;
    const aiko = await member(stack, "aiko");
    const shelf = await musicShelf(stack, [aiko], SONGS);
    const trackId = trackAt(shelf, 0);
    const { playbackId } = await aiko.signedIn.client.mutation(api.music.play.start, { trackId });
    const { deviceId } = await enroll(aiko.signedIn, "Kitchen speaker");
    // The device measured its clock an hour behind the server's.
    const clockOffsetMs = 3_600_000;
    const startedAt = Date.now() - clockOffsetMs - 50_000;

    const ended = {
      ...startOf(trackId, playbackId, startedAt, { endedAt: startedAt + 40_000 }),
      end: "finished" as const,
      autoplay: true,
      session: true,
    };

    expect(
      await aiko.signedIn.client.mutation(api.music.play.end, { listens: [ended], clockOffsetMs }),
    ).toEqual({ recorded: 1 });

    // A resend, as after a reconnect or a relaunch, and a resend in another batch, record nothing.
    expect(
      await aiko.signedIn.client.mutation(api.music.play.end, {
        listens: [ended, { ...ended, heardMs: 5_000, end: "stopped" }],
        clockOffsetMs,
      }),
    ).toEqual({ recorded: 0 });

    const [row, ...rest] = await listensOf(aiko);

    expect(rest).toEqual([]);
    expect(row).toMatchObject({
      trackId,
      title: "Opening",
      artist: "Seed Artist",
      album: "Listen One",
      durationMs: 1000,
      playbackId,
      heardMs: 40_000,
      end: "finished",
      autoplay: true,
      session: true,
      deviceId,
      utcOffsetMinutes: -300,
    });
    // However long the call took to run, its times are the device's moved by the offset.
    expect(row?.startedAt).toBe(startedAt + clockOffsetMs);
    expect(row?.endedAt).toBe(startedAt + clockOffsetMs + 40_000);
  });

  it("records each downloaded copy's start once by its song and start, however often its batch is sent", async () => {
    if (stack === undefined) return;
    const aiko = await member(stack, "aiko");
    const shelf = await musicShelf(stack, [aiko], SONGS);
    const trackId = trackAt(shelf, 2);
    const now = Date.now();

    const listens = [
      startOf(trackId, null, now - 300_000, { heardMs: 3_000 }),
      startOf(trackId, null, now - 200_000),
      startOf(trackId, null, now - 200_000),
    ];

    expect(
      await aiko.signedIn.client.mutation(api.music.play.end, { listens, clockOffsetMs: 0 }),
    ).toEqual({ recorded: 2 });
    expect(
      await aiko.signedIn.client.mutation(api.music.play.end, { listens, clockOffsetMs: 0 }),
    ).toEqual({ recorded: 0 });

    expect(
      (await listensOf(aiko)).map((row) => [row.trackId, row.playbackId, row.heardMs, row.end]),
    ).toEqual([
      [trackId, null, 40_000, "skipped"],
      [trackId, null, 3_000, "skipped"],
    ]);
  });

  it("pages your own starts newest first, and cuts heard time at a day", async () => {
    if (stack === undefined) return;
    const [aiko, sam] = await Promise.all([member(stack, "aiko"), member(stack, "sam")]);
    const shelf = await musicShelf(stack, [aiko, sam], SONGS);
    const now = Date.now();

    const listens = [0, 2, 0, 2, 0].map((index, order) =>
      startOf(trackAt(shelf, index), null, now - 600_000 + order * 60_000, {
        heardMs: order === 4 ? 100 * COUNT_CEILING_MS : 1_000 * order,
      }),
    );

    expect(
      await aiko.signedIn.client.mutation(api.music.play.end, { listens, clockOffsetMs: 0 }),
    ).toEqual({ recorded: 5 });

    const rows = await listensOf(aiko);

    expect(rows.map((row) => row.startedAt)).toEqual(
      rows.map((row) => row.startedAt).toSorted((a, b) => b - a),
    );
    // The last start claims far more than a day heard: it keeps a day.
    expect(rows.map((row) => row.heardMs)).toEqual([COUNT_CEILING_MS, 3_000, 2_000, 1_000, 0]);
    expect(await listensOf(sam)).toEqual([]);
  });

  it("leaves out starts it cannot record, and refuses a batch too large or a key that cannot play", async () => {
    if (stack === undefined) return;
    const [aiko, sam] = await Promise.all([member(stack, "aiko"), member(stack, "sam")]);
    const kid = await explicitKid(stack, "kid");
    const shelf = await musicShelf(stack, [aiko, kid], SONGS);
    const at = Date.now() - 60_000;

    // A song Sam may not play, a kid's explicit song, and a playback id no start made.
    expect(
      await sam.signedIn.client.mutation(api.music.play.end, {
        listens: [startOf(trackAt(shelf, 0), null, at)],
        clockOffsetMs: 0,
      }),
    ).toEqual({ recorded: 0 });
    expect(
      await kid.signedIn.client.mutation(api.music.play.end, {
        listens: [startOf(trackAt(shelf, 1), null, at), startOf(trackAt(shelf, 0), null, at)],
        clockOffsetMs: 0,
      }),
    ).toEqual({ recorded: 1 });
    expect(
      await aiko.signedIn.client.mutation(api.music.play.end, {
        listens: [
          startOf(trackAt(shelf, 0), "x".repeat(65), at),
          startOf(trackAt(shelf, 0), "", at),
          startOf(trackAt(shelf, 0), null, -1),
        ],
        clockOffsetMs: 0,
      }),
    ).toEqual({ recorded: 0 });

    expect(
      await refusal(
        aiko.signedIn.client.mutation(api.music.play.end, {
          listens: Array.from({ length: 51 }, (_, index) =>
            startOf(trackAt(shelf, 0), null, at - index),
          ),
          clockOffsetMs: 0,
        }),
      ),
    ).toBe("invalid_args");
    expect(
      await refusal(
        aiko.signedIn.client.mutation(api.music.play.end, {
          listens: [startOf(trackAt(shelf, 0), null, at)],
          clockOffsetMs: 1.5,
        }),
      ),
    ).toBe("invalid_args");

    const { key } = await aiko.signedIn.client.action(api.core.auth.apiKeys.create, {
      name: `read-${unique()}`,
      scopes: ["music:read"],
    });

    const reader = await signIn(stack, "apiKey", { key });

    expect(
      await refusal(
        reader.client.mutation(api.music.play.end, {
          listens: [startOf(trackAt(shelf, 0), null, at)],
          clockOffsetMs: 0,
        }),
      ),
    ).toBe("forbidden");
    expect(await listensOf(aiko)).toEqual([]);
  });

  it("records a start its offset moves past the server's clock as ending no later than now, keeping its heard time", async () => {
    if (stack === undefined) return;
    const aiko = await member(stack, "aiko");
    const shelf = await musicShelf(stack, [aiko], SONGS);
    // Heard offline for 40 seconds on a phone whose clock ran an hour fast, then set right before
    // the send: the offset it measures is about 0, so both times land past now.
    const startedAt = Date.now() + 3_600_000 - 40_000;
    const before = Date.now();

    expect(
      await aiko.signedIn.client.mutation(api.music.play.end, {
        listens: [startOf(trackAt(shelf, 0), null, startedAt)],
        clockOffsetMs: 0,
      }),
    ).toEqual({ recorded: 1 });

    const after = Date.now();
    const [row] = await listensOf(aiko);

    expect(row?.startedAt).toBeGreaterThanOrEqual(before);
    expect(row?.startedAt).toBeLessThanOrEqual(after);
    expect(row?.endedAt).toBe(row?.startedAt);
    expect(row?.heardMs).toBe(40_000);
  });

  it("keeps a start's heard time when its device's clock is set back during the song", async () => {
    if (stack === undefined) return;
    const aiko = await member(stack, "aiko");
    const shelf = await musicShelf(stack, [aiko], SONGS);
    // Heard for 40 seconds on a phone whose clock ran an hour fast when the song began and was set
    // right before it ended.
    const endedAt = Date.now();

    expect(
      await aiko.signedIn.client.mutation(api.music.play.end, {
        listens: [startOf(trackAt(shelf, 0), null, endedAt + 3_600_000 - 40_000, { endedAt })],
        clockOffsetMs: 0,
      }),
    ).toEqual({ recorded: 1 });

    const [row] = await listensOf(aiko);

    expect(row?.heardMs).toBe(40_000);
  });

  it("refuses a start as not_found without a grant, for a kid's explicit song, and when missing", async () => {
    if (stack === undefined) return;
    const [aiko, sam] = await Promise.all([member(stack, "aiko"), member(stack, "sam")]);
    const kid = await explicitKid(stack, "kid");
    const shelf = await musicShelf(stack, [aiko, kid], SONGS);

    expect(
      await refusal(
        sam.signedIn.client.mutation(api.music.play.start, { trackId: trackAt(shelf, 0) }),
      ),
    ).toBe("not_found");
    expect(
      await refusal(
        kid.signedIn.client.mutation(api.music.play.start, { trackId: trackAt(shelf, 1) }),
      ),
    ).toBe("not_found");
    expect(
      await refusal(
        kid.signedIn.client.mutation(api.music.likes.set, {
          trackId: trackAt(shelf, 1),
          liked: true,
        }),
      ),
    ).toBe("not_found");
    expect(
      (await kid.signedIn.client.mutation(api.music.play.start, { trackId: trackAt(shelf, 0) }))
        .trackId,
    ).toBe(trackAt(shelf, 0));

    const { key } = await aiko.signedIn.client.action(api.core.auth.apiKeys.create, {
      name: `read-${unique()}`,
      scopes: ["music:read"],
    });

    const reader = await signIn(stack, "apiKey", { key });

    expect(
      await refusal(reader.client.mutation(api.music.play.start, { trackId: trackAt(shelf, 0) })),
    ).toBe("forbidden");
  });

  it("starts a song for a guest whose link covers its album, and no song of another album", async () => {
    if (stack === undefined) return;
    const aiko = await member(stack, "aiko");
    const maker = await member(stack, "link-maker", "admin");
    const shelf = await musicShelf(stack, [aiko], SONGS, maker);
    const opening = trackAt(shelf, 0);

    const albumId = await albumOf(aiko, opening);

    const guest = await guestOf(stack, shelf.manager, {
      domain: "music",
      ref: { type: "album", id: albumId },
    });

    const started = await guest.signedIn.client.mutation(api.music.play.start, {
      trackId: opening,
    });

    expect(started.trackId).toBe(opening);

    // A guest's starts record under their own guest row, as their plays do.
    const ended = {
      listens: [startOf(opening, started.playbackId, Date.now() - 60_000)],
      clockOffsetMs: 0,
    };

    expect(await guest.signedIn.client.mutation(api.music.play.end, ended)).toEqual({
      recorded: 1,
    });
    expect(await guest.signedIn.client.mutation(api.music.play.end, ended)).toEqual({
      recorded: 0,
    });
    expect(
      await refusal(
        guest.signedIn.client.mutation(api.music.play.start, { trackId: trackAt(shelf, 2) }),
      ),
    ).toBe("not_found");
    expect(
      await refusal(
        guest.signedIn.client.query(api.music.albums.list, {
          paginationOpts: { numItems: 5, cursor: null },
        }),
      ),
    ).toBe("forbidden");
  });

  it("deletes a removed library's songs from likes, history, playlists, and queues, and keeps their starts", async () => {
    if (stack === undefined) return;
    const admin = await member(stack, "purge-admin", "admin");
    const aiko = await member(stack, "aiko");
    const shelf = await musicShelf(stack, [aiko], SONGS, admin);
    const kept = await musicShelf(stack, [aiko], [onAlbum("Kept", "Stays")]);
    const gone = trackAt(shelf, 0);
    const stays = trackAt(kept, 0);

    await aiko.signedIn.client.mutation(api.music.likes.set, { trackId: gone, liked: true });

    const started = await aiko.signedIn.client.mutation(api.music.play.start, { trackId: gone });

    await aiko.signedIn.client.mutation(api.music.play.report, {
      trackId: gone,
      playbackId: started.playbackId,
    });
    await aiko.signedIn.client.mutation(api.music.play.end, {
      listens: [startOf(gone, started.playbackId, Date.now() - 60_000)],
      clockOffsetMs: 0,
    });

    const { playlistId } = await aiko.signedIn.client.mutation(api.music.playlists.create, {
      name: "Mixed",
      trackIds: [gone, stays],
    });

    await aiko.signedIn.client.mutation(api.music.queue.autoplay, { on: false });
    await aiko.signedIn.client.mutation(api.music.queue.play, { trackIds: [gone, stays] });

    const before = await aiko.signedIn.client.query(api.music.queue.get, {});

    await admin.signedIn.client.mutation(api.core.libraries.remove, {
      libraryId: shelf.library.libraryId,
    });

    await eventually(
      "the purge to shrink the playlist",
      async () => {
        const playlist = await aiko.signedIn.client.query(api.music.playlists.get, { playlistId });

        return playlist.trackCount === 1 ? playlist : null;
      },
      60_000,
    );

    expect(await likedIds(aiko)).not.toContain(gone);
    expect((await historyOf(aiko)).map((entry) => entry.track.id)).not.toContain(gone);
    // The listening log keeps the start, and the song's names with it.
    expect(
      (await listensOf(aiko)).map((row) => [row.trackId, row.title, row.album, row.end]),
    ).toEqual([[gone, "Opening", "Listen One", "skipped"]]);

    const queue = await aiko.signedIn.client.query(api.music.queue.get, {});

    const entries = await aiko.signedIn.client.query(api.music.queue.list, {
      paginationOpts: { numItems: 10, cursor: null },
    });

    expect(queue.count).toBe(1);
    expect(entries.page.map((entry) => entry.track.id)).toEqual([stays]);
    expect(queue.current).toBe(entries.page[0]?.itemId ?? null);
    // The purge's change to the queue moves its revision on, as a queue command's does.
    expect(queue.revision).toBeGreaterThan(before.revision);
    expect(entries.revision).toBe(queue.revision);
  });
});
