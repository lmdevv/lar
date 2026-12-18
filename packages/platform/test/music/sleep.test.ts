import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import { api, internal } from "../../convex/_generated/api";
import { runFunction } from "../admin";
import { idle, move, playing, report, requested } from "../connect";
import { enroll, member } from "../devices";
import { refusal, signInAs } from "../sign-in";
import { coreStackFromEnvFile } from "../stack-env";
import { catalog, guestOf, joinedView } from "../together";
import { musicShelf, onAlbum, trackAt } from "./shelf";

const stack = coreStackFromEnvFile();

const sleep = api.music.sleep;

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
