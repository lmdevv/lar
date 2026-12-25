import { setTimeout as sleep } from "node:timers/promises";

import type { FunctionArgs, FunctionReturnType } from "convex/server";
import { getDocumentSize } from "convex/values";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import { api, internal } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { kindDef } from "../../convex/core/jobs/kinds";
import { SERVER, can } from "../../convex/core/permissions/policy";
import type { Principal } from "../../convex/core/permissions/policy";
import {
  MUSIC_BOUNDS,
  TABLE_BYTES,
  artistSidecarKeyWithin,
  fitArtist,
  fitArtistArtwork,
  providerApiKeyWithin,
} from "../../convex/music/fit";
import { logMark, patchByHand, runFunction, usageSince } from "../admin";
import { eventually, retrying } from "../core/jobs/driver";
import { member } from "../devices";
import type { Member } from "../devices";
import { runServer } from "../service";
import { refusal } from "../sign-in";
import { coreStackFromEnvFile } from "../stack-env";
import type { CoreStack } from "../stack-env";
import { ArtistId, Lease, claimScan, finishScan, musicLibrary, upsertAll } from "./catalog";
import { musicTrack } from "./scanned";
import type { ScannedTrack } from "./scanned";

const stack = coreStackFromEnvFile();

/** `count` of a 3-byte character, the most bytes text of that length can take. */
const wide = (count: number): string => "語".repeat(count);

// SAFETY: a type predicate over a fixed string. Convex ids are opaque strings of 32 characters,
// and these documents are only measured, never written.
const isId = <Table extends "libraries" | "artists" | "users">(
  _table: Table,
  value: string,
): value is Id<Table> => value.length === 32;

const idOf = <Table extends "libraries" | "artists" | "users">(table: Table): Id<Table> => {
  const value = "k".repeat(32);

  if (!isId(table, value)) throw new Error("an id is 32 characters");

  return value;
};

describe("artist artwork bounds and invariants", () => {
  it("keeps artists with portraitHash and coverHash at maximums within TABLE_BYTES.artists", () => {
    const validHash = "a".repeat(64);

    const fitted = fitArtist({
      libraryId: idOf("libraries"),
      name: wide(10_000),
      key: wide(10_000),
      albumCount: 42,
      trackCount: 300,
      explicitTrackCount: 12,
      artHash: "b".repeat(MUSIC_BOUNDS.artHash),
      portraitHash: "c".repeat(MUSIC_BOUNDS.artHash),
      portraitSource: "manual",
      coverHash: "d".repeat(MUSIC_BOUNDS.artHash),
      coverSource: "sidecar",
      searchText: wide(10_000),
      tie: crypto.randomUUID(),
    });

    expect(getDocumentSize(fitted)).toBeLessThanOrEqual(TABLE_BYTES.artists);
    expect(fitted.portraitHash).toHaveLength(MUSIC_BOUNDS.artHash);
    expect(fitted.coverHash).toHaveLength(MUSIC_BOUNDS.artHash);

    const overBound = fitArtist({
      libraryId: idOf("libraries"),
      name: "Artist",
      key: "artist",
      albumCount: 1,
      artHash: validHash,
      portraitHash: "p".repeat(MUSIC_BOUNDS.artHash + 1),
      coverHash: "c".repeat(MUSIC_BOUNDS.artHash + 1),
      searchText: "artist",
      tie: crypto.randomUUID(),
    });

    expect(overBound.portraitHash).toBeNull();
    expect(overBound.coverHash).toBeNull();

    const legacy = fitArtist({
      libraryId: idOf("libraries"),
      name: "Artist",
      key: "artist",
      albumCount: 1,
      artHash: null,
      searchText: "artist",
      tie: crypto.randomUUID(),
    });

    expect(legacy.portraitHash).toBeUndefined();
    expect(legacy.coverHash).toBeUndefined();
  });

  it("keeps artistArtwork, artistArtworkLookups, and artistArtworkSettings within 2 KiB", () => {
    const layer = fitArtistArtwork({
      artistId: idOf("artists"),
      libraryId: idOf("libraries"),
      slot: "portrait",
      source: "sidecar",
      artHash: "e".repeat(MUSIC_BOUNDS.artHash),
      sidecarKey: wide(10_000),
      provider: wide(10_000),
      updatedAt: Number.MAX_SAFE_INTEGER,
    });

    expect(getDocumentSize(layer)).toBeLessThanOrEqual(TABLE_BYTES.artistArtwork);
    expect(layer.sidecarKey).toBe(artistSidecarKeyWithin(wide(10_000)));
    expect(() =>
      fitArtistArtwork({
        artistId: idOf("artists"),
        libraryId: idOf("libraries"),
        slot: "cover",
        source: "remote",
        artHash: "",
        updatedAt: Date.now(),
      }),
    ).toThrow();

    const lookupDoc = {
      artistId: idOf("artists"),
      libraryId: idOf("libraries"),
      revision: "f".repeat(64),
      checkedAt: Number.MAX_SAFE_INTEGER,
      status: "partial" as const,
    };

    expect(getDocumentSize(lookupDoc)).toBeLessThanOrEqual(TABLE_BYTES.artistArtworkLookups);

    const settingsDoc = {
      remote: true,
      audioDbApiKey: providerApiKeyWithin(wide(10_000)),
      fanartApiKey: providerApiKeyWithin(wide(10_000)),
    };

    expect(getDocumentSize(settingsDoc)).toBeLessThanOrEqual(TABLE_BYTES.artistArtworkSettings);
    expect(providerApiKeyWithin("   ")).toBeNull();
    expect(providerApiKeyWithin("  key-123  ")).toBe("key-123");
  });

  it("restricts configureArtistArtwork server action to admins and owners", () => {
    const admin: Principal = {
      kind: "person",
      userId: idOf("users"),
      role: "admin",
      scopes: ["admin", "music:edit"],
      restrictions: null,
      sessionKind: "password",
    };

    const plain: Principal = {
      kind: "person",
      userId: idOf("users"),
      role: "member",
      scopes: ["music:read", "music:edit"],
      restrictions: null,
      sessionKind: "password",
    };

    const guest: Principal = {
      kind: "person",
      userId: idOf("users"),
      role: "guest",
      scopes: ["music:play"],
      restrictions: null,
      sessionKind: "guest",
    };

    const service: Principal = {
      kind: "service",
      userId: idOf("users"),
      scopes: [],
    };

    expect(can(admin, "configureArtistArtwork", SERVER).allowed).toBe(true);
    expect(can(plain, "configureArtistArtwork", SERVER).allowed).toBe(false);
    expect(can(guest, "configureArtistArtwork", SERVER).allowed).toBe(false);
    expect(can(service, "configureArtistArtwork", SERVER).allowed).toBe(false);
  });

  it("registers music.artistArtwork in the music.artwork pool with cap 1 and maxStrikes 5", () => {
    const def = kindDef("music.artistArtwork");

    const payload = {
      kind: "music.artistArtwork",
      artistId: idOf("artists"),
      revision: "rev1",
    } as const;

    expect(def.pool).toBe("music.artwork");
    expect(def.cap).toBe(1);
    expect(def.maxStrikes).toBe(5);
    expect(def.item).toBeNull();
    expect(def.dedupeKey(payload)).toBe(`music.artistArtwork:${idOf("artists")}:rev1`);
  });
});

const Claimed = Schema.Union([
  Schema.Struct({
    outcome: Schema.Literal("claimed"),
    lease: Lease,
    payload: Schema.Struct({ kind: Schema.String, artistId: Schema.optional(ArtistId) }),
  }),
  Schema.Struct({ outcome: Schema.Literal("idle") }),
]);

const answered = <Value extends Schema.Top>(value: Value) =>
  Schema.Union([
    Schema.Struct({ outcome: Schema.Literal("held"), value }),
    Schema.Struct({ outcome: Schema.Literals(["canceled", "lost"]) }),
  ]);

const Settled = answered(
  Schema.Struct({ saved: Schema.String, released: Schema.Array(Schema.String) }),
);

const Proceeded = answered(
  Schema.Struct({
    next: Schema.String,
    target: Schema.optional(
      Schema.Struct({ needsPortrait: Schema.Boolean, needsCover: Schema.Boolean }),
    ),
  }),
);

const Synced = answered(
  Schema.Struct({ done: Schema.Finite, released: Schema.Array(Schema.String) }),
);

type Try = FunctionArgs<typeof api.music.artistArtworkLookups.settle>["result"];

type Slot = "portrait" | "cover";

const found = (portrait: string | null, cover: string | null) => ({
  portrait: portrait === null ? null : { hash: portrait, provider: "theaudiodb" },
  cover: cover === null ? null : { hash: cover, provider: "fanart" },
});

const MISS: Try = { outcome: "answered", found: found(null, null) };

/** An artwork hash no other test used. */
const freshArt = (): string => `${crypto.randomUUID()}${crypto.randomUUID()}`.replaceAll("-", "");

const settle = (core: CoreStack, lease: Lease, result: Try) =>
  retrying(() =>
    runServer(core, api.music.artistArtworkLookups.settle, { lease, result }, Settled),
  );

const proceed = (core: CoreStack, lease: Lease) =>
  retrying(() => runServer(core, api.music.artistArtworkLookups.proceed, { lease }, Proceeded));

const claimOnce = (core: CoreStack) =>
  retrying(() =>
    runServer(
      core,
      api.core.jobs.worker.claim,
      { kinds: ["music.artistArtwork"], workerId: "artwork-test", leaseMs: 60_000 },
      Claimed,
    ),
  );

/** Claims `artistId`'s lookup, settling as a miss any other an earlier test left ahead of it. */
const claimLookup = async (
  core: CoreStack,
  artistId: Id<"artists">,
  deadline = Date.now() + 90_000,
): Promise<Lease> => {
  const claim = await claimOnce(core);

  if (claim.outcome === "claimed" && claim.payload.artistId === artistId) return claim.lease;

  if (Date.now() > deadline) throw new Error(`Timed out claiming the lookup of ${artistId}`);

  if (claim.outcome === "claimed") await settle(core, claim.lease, MISS);
  else await sleep(200);

  return claimLookup(core, artistId, deadline);
};

/** Settles waiting lookups as misses until a claim finds none. Answers whose they were. */
const drain = async (
  core: CoreStack,
  seen: ReadonlyArray<Id<"artists"> | undefined> = [],
): Promise<ReadonlyArray<Id<"artists"> | undefined>> => {
  const claim = await claimOnce(core);

  if (claim.outcome === "idle") return seen;

  await settle(core, claim.lease, MISS);

  return drain(core, [...seen, claim.payload.artistId]);
};

type ArtistCard = FunctionReturnType<typeof api.music.artists.list>["page"][number];

/** Every artist `admin` may play, by name. */
const artistsOf = async (
  admin: Member,
  cursor: string | null = null,
  seen: ReadonlyArray<ArtistCard> = [],
): Promise<ReadonlyArray<ArtistCard>> => {
  const answer = await admin.signedIn.client.query(api.music.artists.list, {
    paginationOpts: { numItems: 50, cursor },
  });

  const next = [...seen, ...answer.page];

  return answer.isDone ? next : artistsOf(admin, answer.continueCursor, next);
};

/**
 * A scan held on a new library of `admin`'s holding `tracks`, and the artists it added by name. A
 * library another test shared with the household shows its artists to `admin` too.
 */
const scanned = async (
  core: CoreStack,
  admin: Member,
  name: string,
  tracks: (root: string) => ReadonlyArray<ScannedTrack>,
) => {
  const { libraryId, scanJobId, roots } = await musicLibrary(admin, name);
  const [root] = roots;

  if (root === undefined) throw new Error("the library has no folder");

  const lease = await claimScan(core, scanJobId, 120_000);
  const others = new Set((await artistsOf(admin)).map((artist) => artist.id));

  await upsertAll(core, lease, tracks(root));

  const artists = (await artistsOf(admin)).filter((artist) => !others.has(artist.id));
  const [artist] = artists;

  if (artist === undefined) throw new Error("the library has no artist");

  return { libraryId, lease, root, artists, artistId: artist.id, artistName: artist.name };
};

/** Ends the wait of a lookup that `lease` settled for a retry, as the core does when it is over. */
const wake = async (core: CoreStack, { jobId, attempt }: Lease): Promise<void> => {
  await patchByHand(core, "jobs", [jobId], { waitUntil: Date.now() - 1 });
  await runFunction(core, internal.core.jobs.leases.wake, { jobId, attempt }, Schema.Null);
};

/** A name of 600 characters that starts with `label`, nearly all of them 3 bytes long. */
const long = (label: string): string => `${label} `.padEnd(600, "語");

const oneSong = (artist: string) => (root: string) => [
  musicTrack(`${root}/${artist}/First/1.flac`, 1000, 1, { artist, album: "First" }),
];

const artistOf = async (admin: Member, artistId: Id<"artists">) =>
  (await admin.signedIn.client.query(api.music.artists.get, { artistId })).artist;

const request = async (admin: Member, artistId: Id<"artists">): Promise<boolean> =>
  (await admin.signedIn.client.mutation(api.music.artists.requestArtwork, { artistId })).queued;

const clear = (admin: Member, artistId: Id<"artists">, slot: Slot) =>
  admin.signedIn.client.mutation(api.music.artists.clearArtworkOverride, { artistId, slot });

/** Pins an upload as the media server does. */
const upload = (core: CoreStack, artistId: Id<"artists">, slot: Slot, hash: string) =>
  retrying(() =>
    runServer(
      core,
      api.music.artistArtwork.setOverride,
      { artistId, slot, hash },
      Schema.Struct({ released: Schema.Array(Schema.String) }),
    ),
  );

const syncSidecar = (core: CoreStack, lease: Lease, artistKey: string, portrait: string | null) =>
  retrying(() =>
    runServer(
      core,
      api.music.scanner.artistSidecars,
      {
        lease,
        updates: [
          {
            artistKey,
            portrait:
              portrait === null ? null : { hash: portrait, key: `artist.jpg:1:${portrait}` },
            cover: null,
          },
        ],
      },
      Synced,
    ),
  );

const usedOf = async (core: CoreStack, hashes: ReadonlyArray<string>) =>
  (
    await runServer(
      core,
      api.music.art.inUse,
      { hashes: [...hashes] },
      Schema.Struct({ inUse: Schema.Array(Schema.String) }),
    )
  ).inUse;

describe.skipIf(stack === undefined)("artist artwork on the stack", { timeout: 240_000 }, () => {
  it("show a manual image over a sidecar over a remote one, and fall back as each goes", async () => {
    if (stack === undefined) return;
    const admin = await member(stack, "artwork-order", "admin");

    const { lease, artistId, artistName } = await scanned(
      stack,
      admin,
      "Order",
      oneSong("Order Band"),
    );

    const [remote, sidecar, manual, cover] = [freshArt(), freshArt(), freshArt(), freshArt()];

    const shows = async (source: string, hash: string) => {
      const artist = await artistOf(admin, artistId);

      expect(artist).toMatchObject({ portraitSource: source, coverSource: "remote" });
      expect(artist.portraitUrl).toContain(hash);
      expect(artist.coverUrl).toContain(cover);
    };

    await upload(stack, artistId, "portrait", manual);
    await syncSidecar(stack, lease, artistName, sidecar);
    expect(await request(admin, artistId)).toBe(true);
    expect(
      await settle(stack, await claimLookup(stack, artistId), {
        outcome: "answered",
        found: found(remote, cover),
      }),
    ).toEqual({ outcome: "held", value: { saved: "found", released: [] } });
    await shows("manual", manual);

    expect(await clear(admin, artistId, "portrait")).toEqual({ released: [manual] });
    await shows("sidecar", sidecar);

    expect(await syncSidecar(stack, lease, artistName, null)).toEqual({
      outcome: "held",
      value: { done: 1, released: [sidecar] },
    });
    await shows("remote", remote);
    expect(await request(admin, artistId)).toBe(false);

    await finishScan(stack, lease);
  });

  it("look an artist up again once the image that covered a slot is gone", async () => {
    if (stack === undefined) return;
    const admin = await member(stack, "artwork-clear", "admin");

    const { lease, artistId, artistName } = await scanned(
      stack,
      admin,
      "Clear",
      oneSong("Clear Band"),
    );

    const answerCover = async () =>
      settle(stack, await claimLookup(stack, artistId), {
        outcome: "answered",
        found: found(null, freshArt()),
      });

    await upload(stack, artistId, "portrait", freshArt());
    expect(await request(admin, artistId)).toBe(true);
    await answerCover();
    expect(await request(admin, artistId)).toBe(false);

    // Clearing asks for the lookup itself, so this claims it with no request.
    await clear(admin, artistId, "portrait");
    await syncSidecar(stack, lease, artistName, freshArt());
    await answerCover();
    expect(await request(admin, artistId)).toBe(false);

    await syncSidecar(stack, lease, artistName, null);
    expect(await request(admin, artistId)).toBe(true);

    await settle(stack, await claimLookup(stack, artistId), MISS);
    await finishScan(stack, lease);
  });

  it("stop a running lookup that skipped a slot when its image goes, and look again", async () => {
    if (stack === undefined) return;
    const admin = await member(stack, "artwork-running", "admin");
    const { lease, artistId } = await scanned(stack, admin, "Running", oneSong("Running Band"));

    await finishScan(stack, lease);
    await upload(stack, artistId, "portrait", freshArt());
    await request(admin, artistId);

    const running = await claimLookup(stack, artistId);

    expect(await proceed(stack, running)).toMatchObject({
      value: { next: "ask", target: { needsPortrait: false, needsCover: true } },
    });

    await clear(admin, artistId, "portrait");
    expect(
      await settle(stack, running, {
        outcome: "answered",
        found: found(null, freshArt()),
      }),
    ).toEqual({ outcome: "canceled" });

    const again = await claimLookup(stack, artistId);

    expect(await proceed(stack, again)).toMatchObject({
      value: { next: "ask", target: { needsPortrait: true, needsCover: true } },
    });
    await settle(stack, again, MISS);
  });

  it("keep the image a troubled try found, and try the other slot until the last strike", async () => {
    if (stack === undefined) return;
    const admin = await member(stack, "artwork-partial", "admin");
    const { lease, artistId } = await scanned(stack, admin, "Partial", oneSong("Partial Band"));
    const portrait = freshArt();

    await finishScan(stack, lease);
    await request(admin, artistId);

    const first = await claimLookup(stack, artistId);

    expect(
      await settle(stack, first, {
        outcome: "unavailable",
        error: "Fanart.tv is down",
        pauseMs: 0,
        found: found(portrait, null),
      }),
    ).toEqual({ outcome: "held", value: { saved: "retrying", released: [] } });
    expect(await artistOf(admin, artistId)).toMatchObject({
      portraitSource: "remote",
      coverSource: null,
    });

    await wake(stack, first);

    const last = await claimLookup(stack, artistId);
    const better = freshArt();

    await patchByHand(stack, "jobs", [last.jobId], { strikes: 4 });
    expect(
      await settle(stack, last, {
        outcome: "failed",
        error: "Fanart.tv answered nonsense",
        found: found(better, null),
      }),
    ).toEqual({ outcome: "held", value: { saved: "partial", released: [portrait] } });
    expect((await artistOf(admin, artistId)).portraitUrl).toContain(better);
    expect(await request(admin, artistId)).toBe(false);
  });

  it("hold back only the artist an outage left short, and never remember it as a miss", async () => {
    if (stack === undefined) return;
    const admin = await member(stack, "artwork-outage", "admin");

    const { lease, artists } = await scanned(stack, admin, "Outage", (root) => [
      ...oneSong("Outage One")(root),
      ...oneSong("Outage Two")(root),
    ]);

    await finishScan(stack, lease);

    const [first, second] = artists;

    if (first === undefined || second === undefined) throw new Error("two artists were scanned");

    const down: Try = {
      outcome: "unavailable",
      error: "TheAudioDB is down",
      pauseMs: 3_600_000,
      found: found(null, null),
    };

    await request(admin, first.id);

    const waiting = await claimLookup(stack, first.id);

    expect(await settle(stack, waiting, down)).toEqual({
      outcome: "held",
      value: { saved: "retrying", released: [] },
    });

    await request(admin, second.id);

    const last = await claimLookup(stack, second.id);

    await patchByHand(stack, "jobs", [last.jobId], { strikes: 4 });
    expect(await settle(stack, last, down)).toEqual({
      outcome: "held",
      value: { saved: "unavailable", released: [] },
    });
    expect(await request(admin, second.id)).toBe(true);
    await settle(stack, await claimLookup(stack, second.id), MISS);

    // A refresh takes the place of the lookup that waits an hour.
    await admin.signedIn.client.mutation(api.music.artists.refreshArtwork, { artistId: first.id });

    const refreshed = await claimLookup(stack, first.id);

    expect(refreshed.jobId).not.toBe(waiting.jobId);
    await settle(stack, refreshed, MISS);
  });

  it("ask a retry only for the open slot, and stop once both have an image", async () => {
    if (stack === undefined) return;
    const admin = await member(stack, "artwork-retry", "admin");
    const { lease, artistId } = await scanned(stack, admin, "Retry", oneSong("Retry Band"));
    const down = { outcome: "unavailable", error: "Deezer is down", pauseMs: 0 } as const;

    await finishScan(stack, lease);
    await request(admin, artistId);

    const first = await claimLookup(stack, artistId);

    await settle(stack, first, { ...down, found: found(freshArt(), null) });
    await wake(stack, first);

    const second = await claimLookup(stack, artistId);

    expect(await proceed(stack, second)).toMatchObject({
      value: { next: "ask", target: { needsPortrait: false, needsCover: true } },
    });
    expect(await settle(stack, second, { ...down, found: found(null, freshArt()) })).toEqual({
      outcome: "held",
      value: { saved: "found", released: [] },
    });
    expect(await request(admin, artistId)).toBe(false);

    // A refresh may replace both, so trouble on its first try leaves both to a retry.
    await admin.signedIn.client.mutation(api.music.artists.refreshArtwork, { artistId });

    const refresh = await claimLookup(stack, artistId);

    expect(await settle(stack, refresh, { ...down, found: found(null, null) })).toEqual({
      outcome: "held",
      value: { saved: "retrying", released: [] },
    });
    await wake(stack, refresh);

    const retry = await claimLookup(stack, artistId);

    expect(await proceed(stack, retry)).toMatchObject({
      value: { next: "ask", target: { needsPortrait: true, needsCover: true } },
    });

    // A refresh takes the place of a retry that is ready to run, so the filled slot is asked again.
    await settle(stack, retry, { ...down, found: found(freshArt(), null) });
    await wake(stack, retry);
    await admin.signedIn.client.mutation(api.music.artists.refreshArtwork, { artistId });

    const again = await claimLookup(stack, artistId);

    expect(await proceed(stack, again)).toMatchObject({
      value: { next: "ask", target: { needsPortrait: true, needsCover: true } },
    });
    // The portrait an earlier try saved is still there, so finding nothing more is no miss.
    expect(await settle(stack, again, MISS)).toMatchObject({ value: { saved: "partial" } });
  });

  it("look a miss up again once a provider key changes, and no found artist", async () => {
    if (stack === undefined) return;
    const admin = await member(stack, "artwork-keys", "admin");

    const { lease, artists } = await scanned(stack, admin, "Keys", (root) => [
      ...oneSong("Keys Missed")(root),
      ...oneSong("Keys Shown")(root),
    ]);

    await finishScan(stack, lease);

    const [missed, shown] = artists;

    if (missed === undefined || shown === undefined) throw new Error("two artists were scanned");

    await request(admin, missed.id);
    await settle(stack, await claimLookup(stack, missed.id), MISS);
    await request(admin, shown.id);
    await settle(stack, await claimLookup(stack, shown.id), {
      outcome: "answered",
      found: found(freshArt(), freshArt()),
    });
    expect(await request(admin, missed.id)).toBe(false);

    const configure = (fanartApiKey: string | null) =>
      admin.signedIn.client.mutation(api.music.artists.configureArtwork, {
        remote: true,
        fanartApiKey,
      });

    await configure("a first key");
    expect(await request(admin, missed.id)).toBe(true);
    expect(await request(admin, shown.id)).toBe(false);

    // The key changes while the lookup that read the first one runs, so its miss doesn't stand.
    const running = await claimLookup(stack, missed.id);

    await configure("another key");
    await settle(stack, running, MISS);
    expect(await request(admin, missed.id)).toBe(true);
    await settle(stack, await claimLookup(stack, missed.id), MISS);

    // Saving the same key again changes nothing.
    await configure("another key");
    expect(await request(admin, missed.id)).toBe(false);
    await configure(null);
  });

  it("record a miss when the last strike leaves an artist no remote image", async () => {
    if (stack === undefined) return;
    const admin = await member(stack, "artwork-miss", "admin");
    const { lease, artistId } = await scanned(stack, admin, "Miss", oneSong("Miss Band"));

    await finishScan(stack, lease);
    await upload(stack, artistId, "portrait", freshArt());
    await request(admin, artistId);

    const last = await claimLookup(stack, artistId);

    await patchByHand(stack, "jobs", [last.jobId], { strikes: 4 });
    expect(
      await settle(stack, last, { outcome: "failed", error: "nonsense", found: found(null, null) }),
    ).toEqual({
      outcome: "held",
      value: { saved: "miss", released: [] },
    });
    expect(await artistOf(admin, artistId)).toMatchObject({ portraitSource: "manual" });
  });

  it("refuse to pin a hash the artist's library does not use, and pin one its song uses", async () => {
    if (stack === undefined) return;
    const admin = await member(stack, "artwork-pin", "admin");
    const songArt = freshArt();

    const { lease, artistId } = await scanned(stack, admin, "Pin", (root) => [
      musicTrack(`${root}/Pin/First/1.flac`, 1000, 1, { artist: "Pin Band", artHash: songArt }),
    ]);

    await finishScan(stack, lease);

    const elsewhere = freshArt();

    const other = await scanned(stack, admin, "Pin Elsewhere", (root) => [
      musicTrack(`${root}/Other/First/1.flac`, 1000, 1, { artist: "Other", artHash: elsewhere }),
    ]);

    await finishScan(stack, other.lease);

    const pin = (artHash: string) =>
      admin.signedIn.client.mutation(api.music.artists.setArtworkOverride, {
        artistId,
        slot: "cover",
        artHash,
      });

    expect(await refusal(pin(freshArt()))).toBe("invalid_args");
    expect(await refusal(pin("not a hash"))).toBe("invalid_args");
    expect(await refusal(pin(elsewhere))).toBe("invalid_args");
    expect((await artistOf(admin, artistId)).coverSource ?? null).toBeNull();

    expect(await pin(songArt)).toEqual({ released: [] });
    expect((await artistOf(admin, artistId)).coverSource).toBe("manual");
  });

  it("list a layer's hash as in use until its artist goes, with its lookup and queued job", async () => {
    if (stack === undefined) return;
    const admin = await member(stack, "artwork-gone", "admin");

    const { lease, root, artistId } = await scanned(stack, admin, "Gone", oneSong("Gone Band"));
    const [manual, remote, unused] = [freshArt(), freshArt(), freshArt()];

    await upload(stack, artistId, "portrait", manual);
    await request(admin, artistId);
    await settle(stack, await claimLookup(stack, artistId), {
      outcome: "answered",
      found: found(remote, null),
    });
    await admin.signedIn.client.mutation(api.music.artists.refreshArtwork, { artistId });

    expect(await usedOf(stack, [manual, remote, unused])).toEqual([manual, remote]);

    const page = await runServer(
      stack,
      api.music.art.hashes,
      { table: "artistArtwork", cursor: remote.slice(0, -1) },
      Schema.Struct({ hashes: Schema.Array(Schema.String) }),
    );

    expect(page.hashes[0]).toBe(remote);

    const left = () =>
      runFunction(
        stack,
        internal.music.probe.artistArtworkLeft,
        { artistId },
        Schema.Struct({
          layers: Schema.Finite,
          lookups: Schema.Finite,
          queued: Schema.Finite,
        }),
      );

    expect(await left()).toEqual({ layers: 2, lookups: 1, queued: 1 });

    // The song's file now names another artist, which leaves the first with nothing.
    await upsertAll(stack, lease, [
      musicTrack(`${root}/Gone Band/First/1.flac`, 1001, 2, { artist: "Heir", album: "First" }),
    ]);
    await finishScan(stack, lease);

    await eventually("the artist's artwork to go", async () => {
      const { layers, lookups, queued } = await left();

      return layers + lookups + queued === 0 ? true : null;
    });
    expect(await usedOf(stack, [manual, remote])).toEqual([]);
  });

  it("backfill artists of 20 albums and 30 songs with the longest names inside each call's bytes", async () => {
    if (stack === undefined) return;
    const admin = await member(stack, "artwork-backfill", "admin");
    const count = 22;

    const { libraryId, lease, artists } = await scanned(stack, admin, "Backfill", (root) =>
      Array.from({ length: count * 30 }, (_, n) => {
        const artist = Math.floor(n / 30);

        return musicTrack(`${root}/${artist}/${`${n}`.padEnd(1300, "語")}.flac`, 1000, 1, {
          title: long(`${n}`),
          artist: long(`Artist ${artist}`),
          album: long(`Album ${artist}-${n % 20}`),
          genre: "語".repeat(200),
          folderArt: `${n}`.padEnd(1200, "語"),
          lyricsFiles: `${n}`.padEnd(1200, "語"),
        });
      }),
    );

    await finishScan(stack, lease);
    expect(artists).toHaveLength(count);
    await drain(stack);

    const mark = await logMark(stack);

    await runFunction(
      stack,
      internal.music.artistArtworkLookups.backfill,
      { libraryIds: [libraryId], after: null },
      Schema.Null,
    );

    const looked = await eventually(
      "every artist's lookup",
      async () => {
        const status = await admin.signedIn.client.query(api.music.artists.artworkStatus, {});

        return status.queuedJobs === count ? drain(stack) : null;
      },
      60_000,
    );

    expect(new Set(looked)).toEqual(new Set(artists.map((artist) => artist.id)));

    const calls = await usageSince(stack, mark, internal.music.artistArtworkLookups.backfill, 2);

    expect(calls.every((call) => call.committed && call.bytes <= 12 * 1024 * 1024)).toBe(true);
  });
});
