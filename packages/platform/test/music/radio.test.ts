import { serverFunctions } from "@lar-media/contracts/server-functions";
import { SLEEP_FADE_MS } from "@lar-media/contracts/sleep-timer";
import { describe, expect, it } from "vitest";

import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { inOrder } from "../../convex/core/lib/inOrder";
import { member, sharedAdmin } from "../devices";
import { guestOf } from "../guests";
import { sessionOf } from "../probe";
import type { Session } from "../probe";
import { runServer } from "../service";
import { refusal, signIn } from "../sign-in";
import { coreStackFromEnvFile } from "../stack-env";
import type { CoreStack } from "../stack-env";
import { deploymentTicketKeys } from "../ticket-keys";
import { allPages, explicitKid, musicShelf, onAlbum, trackAt } from "./shelf";

const stack = coreStackFromEnvFile();

const radio = api.music.radio;

const station = { name: "Night radio", url: "https://radio.example/stream?token=secret" };

const stationuuid = "33f27dee-5214-499c-8b56-69fa0000dc62";

const png =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/6tUAAAAASUVORK5CYII=";

const access = (core: CoreStack, { userId, sessionId }: Session, stationId: Id<"radioStations">) =>
  runServer(
    core,
    radio.access,
    { userId, sessionId, stationId },
    serverFunctions.radioAccess.result,
  );

const listed = async ({ signedIn }: Session) =>
  (
    await allPages((cursor) =>
      signedIn.client.query(radio.list, { paginationOpts: { numItems: 2, cursor } }),
    )
  ).rows.map((row) => row.id);

describe.skipIf(stack === undefined)("Internet radio on the core", { timeout: 60_000 }, () => {
  it("hides private stations even from admins, applies household grants and keeps URLs on the server", async () => {
    if (stack === undefined) return;
    const owner = await member(stack, "radio");
    const listener = await member(stack, "listener");
    const admin = await sharedAdmin(stack);
    const author = owner.signedIn.client;
    const user = listener.signedIn.client;
    const moderator = admin.signedIn.client;
    const saved = await author.mutation(radio.create, { ...station, stationuuid, favicon: png });
    const { stationId } = saved;

    expect(await listed(owner)).toContain(stationId);
    expect(await listed(admin)).not.toContain(stationId);
    expect(await refusal(moderator.query(radio.get, saved))).toBe("not_found");
    expect(await refusal(moderator.mutation(radio.remove, saved))).toBe("not_found");
    expect(await refusal(user.mutation(radio.play, saved))).toBe("not_found");
    expect(await access(stack, listener, stationId)).toEqual({ state: "ended" });
    await author.mutation(radio.share, { ...saved, access: "view" });
    expect(await listed(listener)).toContain(stationId);
    const card = await user.query(radio.get, saved);
    expect(card).toMatchObject({
      name: station.name,
      stationuuid,
      artUrl: png,
      shared: true,
      canEdit: false,
    });
    expect(JSON.stringify(card)).not.toContain("secret");
    expect(await refusal(user.mutation(radio.update, { ...saved, name: "No" }))).toBe("forbidden");
    await moderator.mutation(radio.update, { ...saved, name: "New name" });
    expect(await user.query(radio.get, saved)).toMatchObject({ name: "New name" });
    await author.mutation(radio.share, { ...saved, access: "edit" });
    await user.mutation(radio.update, { ...saved, name: "Edited", artwork: png, favicon: null });
    expect(await author.query(radio.get, saved)).toMatchObject({ name: "Edited", artUrl: png });
    expect(await refusal(user.mutation(radio.share, { ...saved, access: "private" }))).toBe(
      "forbidden",
    );

    const ticket = await user.mutation(radio.test, saved);
    expect(ticket.testPath).toBe(`/media/radio/${stationId}/test`);
    expect(await user.query(radio.recent, {})).toEqual([]);
    const start = await user.mutation(radio.play, saved);
    expect(start.streamPath).toBe(`/media/radio/${stationId}/stream`);
    expect(start.metadataPath).toBe(`/media/radio/${stationId}/metadata`);
    expect(JSON.stringify(start)).not.toContain("secret");
    const ring = await deploymentTicketKeys();

    const admit = (value: string, kind: "radio" | "radiotest") =>
      ring.admit(
        {
          ticket: value,
          route: { purposes: ["play"], resource: { kind, id: stationId } },
          readSession: async ({ userId, sessionId }) =>
            userId === listener.userId && sessionId === listener.sessionId ? "live" : "ended",
        },
        Date.now(),
      );

    expect((await admit(start.ticket, "radio")).ok).toBe(true);
    expect((await admit(ticket.ticket, "radiotest")).ok).toBe(true);
    expect((await admit(ticket.ticket, "radio")).ok).toBe(false);
    expect(await access(stack, listener, stationId)).toMatchObject({
      state: "live",
      url: station.url,
    });
    expect(
      await refusal(
        user.query(radio.access, {
          userId: listener.userId,
          sessionId: listener.sessionId,
          stationId,
        }),
      ),
    ).toBe("forbidden");
    await user.mutation(radio.favorite, { ...saved, favorite: true });
    await user.mutation(radio.favorite, { ...saved, favorite: true });
    expect(await user.query(radio.recent, {})).toMatchObject([{ id: stationId, favorite: true }]);
    expect(await author.query(radio.get, saved)).toMatchObject({
      favorite: false,
      lastPlayedAt: null,
    });
    await author.mutation(radio.share, { ...saved, access: "private" });
    expect(await user.query(radio.recent, {})).toEqual([]);
    expect(await access(stack, listener, stationId)).toEqual({ state: "ended" });
    await author.mutation(radio.remove, saved);
    expect(await access(stack, owner, stationId)).toEqual({ state: "ended" });
  });

  it("checks scopes, restrictions and guest sessions and stops access on revocation or sleep", async () => {
    if (stack === undefined) return;
    const admin = await sharedAdmin(stack);
    const author = admin.signedIn.client;
    const kid = await explicitKid(stack, "radio-kid");
    const child = kid.signedIn.client;
    const saved = await author.mutation(radio.create, { ...station, shared: true });
    const { stationId } = saved;
    expect(await refusal(child.mutation(radio.create, station))).toBe("forbidden");
    expect(await refusal(child.mutation(radio.update, { ...saved, url: station.url }))).toBe(
      "forbidden",
    );
    expect(await refusal(child.mutation(radio.play, saved))).toBe("not_found");
    expect(await access(stack, kid, stationId)).toEqual({ state: "ended" });

    const shelf = await musicShelf(stack, [admin], [onAlbum("Radio", "Song")]);

    const guest = await guestOf(stack, admin, {
      domain: "music",
      ref: { type: "track", id: trackAt(shelf, 0) },
    });

    expect(await refusal(guest.signedIn.client.mutation(radio.play, saved))).toBe("not_found");
    expect(await access(stack, guest, stationId)).toEqual({ state: "ended" });

    const made = await author.action(api.core.auth.apiKeys.create, {
      name: "Speaker",
      scopes: ["music:play"],
    });

    const speaker = await sessionOf(await signIn(stack, "apiKey", { key: made.key }));
    expect(await refusal(speaker.signedIn.client.query(radio.get, saved))).toBe("forbidden");
    await speaker.signedIn.client.mutation(radio.play, saved);
    await speaker.signedIn.client.mutation(radio.favorite, { ...saved, favorite: true });
    expect(await author.query(radio.get, saved)).toMatchObject({ favorite: true });
    const timer = await author.mutation(api.music.sleep.set, { mode: "timed", minutes: 5 });

    if (timer.target.mode !== "timed") throw new Error("Missing timed sleep");
    expect(await access(stack, speaker, stationId)).toMatchObject({
      state: "live",
      endsAt: timer.target.endsAt + SLEEP_FADE_MS,
    });
    await author.mutation(api.music.sleep.cancel, { id: timer.id });
    await author.mutation(api.core.auth.apiKeys.revoke, { keyId: made.keyId });
    expect(await access(stack, speaker, stationId)).toEqual({ state: "ended" });
    await author.mutation(radio.remove, saved);
  });

  it("honors restrictions and key limits through the generic grant commands", async () => {
    if (stack === undefined) return;
    const admin = await sharedAdmin(stack);
    const owner = await member(stack, "curator");
    const { client } = owner.signedIn;
    const saved = await client.mutation(radio.create, station);

    const share = {
      resource: { type: "radioStation", id: saved.stationId },
      principal: { kind: "household" },
    } as const;

    const { key } = await client.action(api.core.auth.apiKeys.create, {
      name: "Editor",
      scopes: ["music:edit"],
    });

    const editor = await signIn(stack, "apiKey", { key });

    expect(await refusal(editor.client.mutation(radio.create, { ...station, shared: true }))).toBe(
      "forbidden",
    );
    await client.mutation(api.core.permissions.grants.set, { ...share, level: "view" });
    expect(await refusal(editor.client.mutation(api.core.permissions.grants.remove, share))).toBe(
      "forbidden",
    );
    await client.mutation(api.core.permissions.grants.remove, share);
    await admin.signedIn.client.mutation(api.core.restrictions.set, {
      userId: owner.userId,
      restrictions: {
        maxMovieAge: 10,
        hideUnrated: false,
        hideExplicitMusic: false,
        libraries: null,
      },
    });
    expect(
      await refusal(client.mutation(api.core.permissions.grants.set, { ...share, level: "edit" })),
    ).toBe("forbidden");
    expect(
      await refusal(client.mutation(radio.update, { ...saved, url: "http://radio.example/other" })),
    ).toBe("forbidden");
    expect(await client.query(radio.get, saved)).toMatchObject({ shared: false, canEdit: false });
  });

  it("keeps only one private preview out of grants, station lists and song history", async () => {
    if (stack === undefined) return;
    const owner = await member(stack, "preview");
    const { client } = owner.signedIn;
    const preview = { ...station, stationuuid, preview: true };
    const first = await client.mutation(radio.create, preview);
    const second = await client.mutation(radio.create, preview);

    expect(await refusal(client.mutation(radio.play, first))).toBe("not_found");
    await client.mutation(radio.play, second);
    const live = await access(stack, owner, second.stationId);

    if (live.state !== "live") throw new Error("Missing preview");
    expect(live.endsAt).toBeLessThanOrEqual(Date.now() + 10 * 60_000);
    expect(await listed(owner)).not.toContain(second.stationId);
    expect(await client.query(radio.recent, {})).toEqual([]);
    expect(await refusal(client.mutation(radio.favorite, { ...second, favorite: true }))).toBe(
      "not_found",
    );
    expect(await refusal(client.mutation(radio.share, { ...second, access: "view" }))).toBe(
      "not_found",
    );
    expect(await refusal(client.mutation(radio.create, { ...preview, shared: true }))).toBe(
      "invalid_args",
    );
    await client.action(api.auth.signOut, {});
    expect(await access(stack, owner, second.stationId)).toEqual({ state: "ended" });
  });

  it("keeps the latest twenty distinct stations, isolated from the music queue and play history", async () => {
    if (stack === undefined) return;
    const owner = await member(stack, "recent");
    const { client } = owner.signedIn;

    const saved = await inOrder(
      Array.from({ length: 21 }, (_, n) => n),
      async (n) => {
        const entry = await client.mutation(radio.create, { ...station, name: `Radio ${n}` });
        await client.mutation(radio.play, entry);

        return entry.stationId;
      },
    );

    const latest = saved.at(-1);

    if (latest === undefined) throw new Error("Missing recent station");
    await client.mutation(radio.play, { stationId: latest });
    expect((await client.query(radio.recent, {})).map((row) => row.id)).toEqual(
      saved.slice(1).toReversed(),
    );
    const page = { paginationOpts: { numItems: 10, cursor: null } };
    expect((await client.query(api.music.history.list, page)).page).toEqual([]);
    expect((await client.query(api.music.history.listens, page)).page).toEqual([]);
    expect((await client.query(api.music.queue.list, page)).page).toEqual([]);
  });

  it("rejects malformed addresses, credentials and unsafe or oversized images", async () => {
    if (stack === undefined) return;
    const { client } = (await member(stack, "invalid")).signedIn;

    await Promise.all(
      [
        { url: "file:///etc/passwd" },
        { url: "https://user:password@radio.example/stream" },
        { url: "https://" },
        { name: " " },
        { stationuuid: "wrong" },
        { artwork: "data:image/svg+xml;base64,AAAA" },
        { favicon: "https://intranet.example/icon" },
        { artwork: png + "a".repeat(32 * 1024) },
      ].map(async (args) => {
        expect(await refusal(client.mutation(radio.create, { ...station, ...args }))).toBe(
          "invalid_args",
        );
      }),
    );
  });
});
