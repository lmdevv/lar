import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import { api, internal } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { runFunction } from "../admin";
import { idle, move, playing, report, requested } from "../connect";
import { enroll, member } from "../devices";
import { refusal, signInAs } from "../sign-in";
import type { SignedIn } from "../sign-in";
import { coreStackFromEnvFile } from "../stack-env";
import { catalog, guestOf, joinedView } from "../together";
import { musicShelf, onAlbum, trackAt } from "./shelf";

const stack = coreStackFromEnvFile();

const sleep = api.music.sleep;

/** Seeks the host's playing one-second song past its end, and answers the clock's new revision. */
const seekPastEnd = async (
  host: SignedIn["client"],
  sessionId: Id<"togetherSessions">,
  revision: number,
): Promise<number> => {
  const clock = await host.mutation(api.core.together.control, {
    domain: "music",
    sessionId,
    op: { kind: "seek", positionMs: 1100, revision },
  });

  return clock.revision;
};

describe.skipIf(stack === undefined)("Music sleep", () => {
  it("keeps one timer per listener and fences replaced and cancelled expiries", async () => {
    if (stack === undefined) return;
    const { client } = (await member(stack, "sleep")).signedIn;
    const other = (await member(stack, "awake")).signedIn.client;
    const first = await client.mutation(sleep.set, { mode: "timed", minutes: 1 });
    const second = await client.mutation(sleep.set, { mode: "timed", minutes: 1439 });
    expect(await other.query(sleep.get, {})).toBeNull();
    await other.mutation(sleep.cancel, { id: second.id });
    await client.mutation(sleep.cancel, { id: first.id });
    await runFunction(stack, internal.music.sleep.expire, { id: first.id }, Schema.Null);

    await Promise.all(
      [0, 0.5, 1440].map(async (minutes) => {
        expect(await refusal(client.mutation(sleep.set, { mode: "timed", minutes }))).toBe(
          "invalid_args",
        );
      }),
    );

    expect(await client.query(sleep.get, {})).toEqual(second);
    await client.mutation(sleep.cancel, {});
    await runFunction(stack, internal.music.sleep.expire, { id: second.id }, Schema.Null);
    expect(await client.query(sleep.get, {})).toBeNull();
  });

  it("ignores a late end after a skip and lets the new queue entry clear the timer", async () => {
    if (stack === undefined) return;
    const who = await member(stack, "skip");
    const { client } = who.signedIn;
    await enroll(who.signedIn, "Browser");
    const shelf = await musicShelf(stack, [who], [onAlbum("Sleep", "Song")]);
    const id = trackAt(shelf, 0);
    const play = () => client.mutation(api.music.queue.play, { trackIds: [id] });
    const before = await play();
    await report(who.signedIn, playing({ domain: "music", ref: { type: "track", id } }, 1000));
    const timer = await client.mutation(sleep.set, { mode: "song" });
    const after = await play();
    expect(before.current).not.toBe(after.current);
    expect(await client.mutation(sleep.finish, { id: timer.id, itemKey: before.current })).toBe(
      false,
    );
    expect(await client.query(sleep.get, {})).toEqual(timer);
    expect(await client.mutation(sleep.finish, { id: timer.id, itemKey: after.current })).toBe(
      false,
    );
    expect(await client.query(sleep.get, {})).toBeNull();
  });

  it("rejects the former device's end and pauses a pending Connect load exactly once", async () => {
    if (stack === undefined) return;
    const who = await member(stack, "sleep");
    const phone = who.signedIn;
    const web = await signInAs(stack, who.person);
    const from = await enroll(web, "Browser");
    const to = await enroll(phone, "Phone");
    const shelf = await musicShelf(stack, [who], [onAlbum("Sleep", "Song")]);
    const id = trackAt(shelf, 0);
    const { current } = await web.client.mutation(api.music.queue.play, { trackIds: [id] });
    await report(web, playing({ domain: "music", ref: { type: "track", id } }, 1000));
    await report(phone, idle());
    const end = await web.client.mutation(sleep.set, { mode: "song" });
    await move(web, from.deviceId, to.deviceId);
    expect(await web.client.mutation(sleep.finish, { id: end.id, itemKey: current })).toBe(false);
    expect(await phone.client.query(sleep.get, {})).toEqual(end);
    const timed = await web.client.mutation(sleep.set, { mode: "timed", minutes: 15 });

    const fire = () =>
      runFunction(stack, internal.music.sleep.expire, { id: timed.id }, Schema.Null);

    await fire();
    const pause = await requested(phone);
    expect(pause?.ask).toMatchObject({ kind: "load", playing: false });
    expect((await requested(web))?.ask.kind).toBe("stop");
    await fire();
    expect(await requested(phone)).toEqual(pause);
  });

  it("settles a guest at the natural Jam boundary even when the host advances first", async () => {
    if (stack === undefined) return;
    const library = await catalog(stack);
    const { host, track } = library;
    const guest = await guestOf(stack, library, "late");
    const control = host.signedIn.client;
    const listener = guest.signedIn.client;
    const { link, sessionId } = await control.action(api.core.together.create, { item: track });
    const domain = "music" as const;
    await listener.mutation(api.core.together.join, { domain, link });
    await enroll(guest.signedIn, "Guest player");
    await report(guest.signedIn, {
      output: { kind: "local" },
      playback: { item: track, session: sessionId, playing: true, positionMs: 0 },
      applied: 0,
    });
    const first = await listener.mutation(sleep.set, { mode: "song" });

    if (first.target.mode !== "song") throw new Error("Expected song timer");
    const { entryId } = await control.mutation(api.core.together.add, { item: track, at: "end" });

    const { revision } = await control.mutation(api.core.together.control, {
      domain,
      op: { kind: "play" },
    });

    await control.mutation(api.core.together.ended, {
      domain,
      sessionId,
      entryId: null,
      revision: await seekPastEnd(control, sessionId, revision),
    });
    expect(await listener.query(api.core.together.get, { domain })).toBeNull();
    expect(await listener.query(sleep.get, {})).toBeNull();
    expect(
      await listener.mutation(sleep.finish, { id: first.id, itemKey: first.target.itemKey }),
    ).toBe(false);
    expect(await joinedView(host, domain)).toMatchObject({ entryId, clock: { status: "playing" } });
  });

  it("leaves a guest at a host-first album boundary and stays for another song on the album", async () => {
    if (stack === undefined) return;
    const host = await member(stack, "album-host");
    const guest = await member(stack, "album-guest");

    const shelf = await musicShelf(
      stack,
      [host, guest],
      [onAlbum("One", "First"), onAlbum("One", "Second"), onAlbum("Two", "Third")],
    );

    const domain = "music" as const;

    const song = (index: number) => ({
      domain,
      ref: { type: "track" as const, id: trackAt(shelf, index) },
    });

    const control = host.signedIn.client;
    const listener = guest.signedIn.client;
    const { link, sessionId } = await control.action(api.core.together.create, { item: song(0) });
    await listener.mutation(api.core.together.join, { domain, link });
    const timer = await listener.mutation(sleep.set, { mode: "album" });

    const { entryId: second } = await control.mutation(api.core.together.add, {
      item: song(1),
      at: "end",
    });

    const { entryId: third } = await control.mutation(api.core.together.add, {
      item: song(2),
      at: "end",
    });

    const { revision } = await control.mutation(api.core.together.control, {
      domain,
      op: { kind: "play" },
    });

    const moved = await control.mutation(api.core.together.ended, {
      domain,
      sessionId,
      entryId: null,
      revision: await seekPastEnd(control, sessionId, revision),
    });

    expect((await joinedView(guest, domain)).entryId).toBe(second);
    expect(await listener.query(sleep.get, {})).toEqual(timer);
    await control.mutation(api.core.together.ended, {
      domain,
      sessionId,
      entryId: second,
      revision: await seekPastEnd(control, sessionId, moved.revision),
    });
    expect(await listener.query(api.core.together.get, { domain })).toBeNull();
    expect(await listener.query(sleep.get, {})).toBeNull();
    expect(await joinedView(host, domain)).toMatchObject({
      entryId: third,
      clock: { status: "playing" },
    });
  }, 15000);

  it("keeps a guest through a manual skip and a new membership through an old timer", async () => {
    if (stack === undefined) return;
    const library = await catalog(stack);
    const { host, track } = library;
    const guest = await guestOf(stack, library, "skip");
    const control = host.signedIn.client;
    const listener = guest.signedIn.client;
    const { link, sessionId } = await control.action(api.core.together.create, { item: track });
    const domain = "music" as const;
    await listener.mutation(api.core.together.join, { domain, link });
    await listener.mutation(sleep.set, { mode: "song" });
    const { entryId } = await control.mutation(api.core.together.add, { item: track, at: "end" });
    await control.mutation(api.core.together.control, {
      domain,
      op: { kind: "next", revision: (await joinedView(host, domain)).clock.revision },
    });
    expect((await joinedView(guest, domain)).entryId).toBe(entryId);
    await listener.mutation(sleep.set, { mode: "song" });
    await listener.mutation(api.core.together.leave, { domain });
    await listener.mutation(api.core.together.join, { domain, link });

    const { revision } = await control.mutation(api.core.together.control, {
      domain,
      op: { kind: "play" },
    });

    await control.mutation(api.core.together.ended, {
      domain,
      sessionId,
      entryId,
      revision: await seekPastEnd(control, sessionId, revision),
    });
    expect((await joinedView(guest, domain)).sessionId).toBe(sessionId);
  });

  it("leaves the Jam for a guest and pauses it for the host", async () => {
    if (stack === undefined) return;
    const library = await catalog(stack);
    const { host, track } = library;
    const guest = await guestOf(stack, library, "sleeper");
    const control = host.signedIn.client;
    const listener = guest.signedIn.client;
    const { link } = await control.action(api.core.together.create, { item: track });
    const domain = "music" as const;
    await listener.mutation(api.core.together.join, { domain, link });
    await control.mutation(api.core.together.control, { domain, op: { kind: "play" } });
    const timer = await listener.mutation(sleep.set, { mode: "timed", minutes: 1 });
    await runFunction(stack, internal.music.sleep.expire, { id: timer.id }, Schema.Null);
    expect(await listener.query(api.core.together.get, { domain })).toBeNull();
    expect((await joinedView(host, domain)).clock.status).toBe("playing");
    await listener.mutation(api.core.together.join, { domain, link });
    const shared = await control.mutation(sleep.set, { mode: "timed", minutes: 1 });
    await runFunction(stack, internal.music.sleep.expire, { id: shared.id }, Schema.Null);
    expect((await joinedView(guest, domain)).clock.status).toBe("paused");
    expect((await joinedView(host, domain)).clock.status).toBe("paused");
  });
});
