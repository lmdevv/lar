import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";

import { NodeHttpServer, NodeServices } from "@effect/platform-node";
import { serverFunctions, type SessionStatus } from "@lar-media/contracts/server-functions";
import { loadTicketKeyRing, type TicketResourceKind } from "@lar-media/contracts/ticket";
import { TICKET_TEST_KEYS } from "@lar-media/contracts/ticket-vectors";
import { EpochMillis } from "@lar-media/contracts/units";
import {
  Context,
  Duration,
  Effect,
  Exit,
  Layer,
  Predicate,
  Redacted,
  Scope,
  Stream,
  SubscriptionRef,
} from "effect";
import { HttpServer } from "effect/http";
import { describe, expect, it, onTestFinished } from "vitest";

import * as CoreTickets from "../../core/core-tickets.ts";
import { serve } from "../../http/http-server.ts";
import * as PlaybackToken from "../../playback/playback-grants.ts";
import * as StreamOwners from "../../playback/stream-owners.ts";
import { makeFakeCore, stream } from "../../testing/fake-core.ts";
import { testConfigLayer } from "../../testing/test-config.ts";
import * as Routes from "./routes.ts";
import { localUpstream } from "./testing.ts";

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

const station = "station1";

const first = "user1";

const hour = 3_600_000;

type Access = typeof serverFunctions.radioAccess.result.Type;

const issue = async (userId: string, kind: TicketResourceKind = "radio", now = Date.now()) => {
  const keys = await loadTicketKeyRing(TICKET_TEST_KEYS.k1);

  if (!keys.ok) throw keys.error;

  const ticket = await keys.value.issuePersonal({
    now,
    lifetimeMs: hour,
    playback: crypto.randomUUID(),
    principal: { userId, sessionId: `session${userId}` },
    purpose: "play",
    resource: { kind, id: station },
  });

  if (!ticket.ok) throw ticket.error;

  return ticket.value.ticket;
};

const block = (audio: string, title: string) => {
  const metadata = Buffer.alloc(32);
  metadata.write(`StreamTitle='${title}';`);

  return Buffer.concat([Buffer.from(audio), Buffer.of(2), metadata]);
};

const playlist = "#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXTINF:5,\naudio.aac?key=secret\n";

const setup = async (path = "/live") => {
  const seen: Array<string> = [];
  const open = new Set<ServerResponse>();
  const requested = Promise.withResolvers<void>();

  const upstream = createServer((request, response) => {
    const url = request.url ?? "";
    seen.push(url);

    if (url === "/list.m3u8") {
      response.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
      response.end(playlist);
    } else if (url === "/split-hls") {
      const bytes = Buffer.from(`\uFEFF  ${playlist}`);
      response.writeHead(200, { "content-type": "audio/mpeg" });
      response.write(bytes.subarray(0, 1));
      setImmediate(() => response.end(bytes.subarray(1)));
    } else if (url === "/audio.aac?key=secret") {
      response.writeHead(200, { "content-type": "audio/aac" });
      response.end("segment");
    } else if (url === "/empty") {
      response.writeHead(200, { "content-type": "audio/mpeg" });
      response.end();
    } else if (url === "/denied") {
      response.writeHead(451);
      response.end("private details");
    } else if (url === "/slow") {
      requested.resolve();
    } else if (request.headers["icy-metadata"] === "1") {
      open.add(response);
      response.once("close", () => open.delete(response));
      response.writeHead(200, { "content-type": "audio/mpeg", "icy-metaint": "4" });
      response.write(block("abcd", "First"));
    } else {
      response.writeHead(400);
      response.end();
    }
  });

  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const address = upstream.address();

  if (address === null || Predicate.isString(address)) throw new Error("Expected TCP");

  const scope = await run(Scope.make());
  const abort = new AbortController();

  onTestFinished(async () => {
    abort.abort();
    upstream.closeAllConnections();
    upstream.close();
    await run(Scope.close(scope, Exit.void));
  });

  const url = `http://station.test:${String(address.port)}${path}`;
  const endsAt = EpochMillis.make(Date.now() + hour);
  const live = { state: "live", endsAt, url, checkedAt: Date.now() } as const;
  const access = await run(SubscriptionRef.make<Access>(live));

  const session = await run(
    SubscriptionRef.make<SessionStatus>({ state: "live", endsAt, guest: false }),
  );

  const core = await run(
    makeFakeCore([
      stream(serverFunctions.sessionStatus, ({ userId }) =>
        userId === "guest"
          ? Stream.make({ state: "live" as const, endsAt, guest: true })
          : SubscriptionRef.changes(session),
      ),
      stream(serverFunctions.radioAccess, (args) => {
        if (args.stationId !== station || args.sessionId !== `session${args.userId}`) {
          return Stream.make({ state: "ended" as const });
        }

        return args.userId === first
          ? SubscriptionRef.changes(access)
          : Stream.make(live).pipe(Stream.concat(Stream.never));
      }),
    ]),
  );

  const http = serve(Routes.layer).pipe(
    Layer.provideMerge(NodeHttpServer.layer(createServer, { port: 0, host: "127.0.0.1" })),
    Layer.provideMerge(
      CoreTickets.layer({
        ticketKeys: Redacted.make(TICKET_TEST_KEYS.k1),
        idle: Duration.seconds(30),
      }),
    ),
    Layer.provide([
      StreamOwners.layer,
      core.layer,
      localUpstream,
      testConfigLayer({ LAR_GUEST_URL: "http://localhost" }),
    ]),
    Layer.provideMerge(NodeServices.layer),
  );

  const built = await run(Layer.buildWithScope(http, scope));

  const base = await run(
    HttpServer.addressFormattedWith(Effect.succeed).pipe(Effect.provideContext(built)),
  );

  const token = await issue(first);

  const get = (target: string, origin = base) =>
    fetch(origin + target, { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(5000)]) });

  const link = (route = "stream", ticket = token) =>
    `/media/radio/${station}/${route}?ticket=${ticket}`;

  return {
    get,
    link,
    base,
    open,
    seen,
    access,
    session,
    token,
    requested: requested.promise,
    tokens: Context.get(built, PlaybackToken.Service),
  };
};

const read = async (response: Response) => {
  expect(response.status).toBe(200);
  const reader: ReadableStreamDefaultReader<Uint8Array> | undefined = response.body?.getReader();

  if (reader === undefined) throw new Error("Expected a response body");

  const next = async () => {
    const chunk = await reader.read();

    return chunk.done ? "" : new TextDecoder().decode(chunk.value);
  };

  return { next, cancel: () => reader.cancel() };
};

describe("signed radio routes", () => {
  it("keeps raw URLs, other tickets, guests and expired starts away from the station", async () => {
    const { get, link, base, seen, tokens, token } = await setup();

    expect((await get("/media/radio/station1/stream?url=http://localhost")).status).toBe(401);
    expect((await get(link() + "&url=https://example.com")).status).toBe(400);
    expect((await get(link() + "&ticket=two")).status).toBe(400);
    expect((await get(link().replace(station, "station2"))).status).toBe(401);
    expect((await get(link("stream", await issue(first, "track")))).status).toBe(401);
    expect(
      (await get(link("stream", await issue(first, "radio", Date.now() - 2 * hour)))).status,
    ).toBe(401);
    expect((await get(link("stream", await issue("guest")))).status).toBe(410);

    const guest = base.replace("127.0.0.1", "localhost");

    const responses = await Promise.all(
      ["stream", "metadata", "test", "hls/child"].map((route) => get(link(route), guest)),
    );

    expect(responses.map((response) => response.status)).toEqual([404, 404, 404, 404]);

    const refusal = await run(Effect.flip(tokens.verify(Redacted.make(token), PlaybackToken.PLAY)));

    expect(refusal).toMatchObject({ reason: "wrong_purpose" });
    expect(seen).toEqual([]);
  });

  it("shares a single Icecast connection, strips metadata and cuts off only revoked listeners", async () => {
    const { get, link, open, seen, access, session } = await setup();
    const two = await issue("user2");
    const a = await read(await get(link()));
    const b = await read(await get(link("stream", two)));
    const updates = await get(link("metadata"));

    expect(updates.headers.get("content-type")).toContain("text/event-stream");

    const events = await read(updates);
    expect(await a.next()).toBe("abcd");
    expect(await b.next()).toBe("abcd");

    let event = await events.next();

    if (!event.includes("data:") || !event.includes(": connected")) event += await events.next();

    expect(event).toContain('data: {"title":"First"}\n\n');
    expect(seen).toEqual(["/live"]);

    const stopped = Promise.all([a.next(), events.next()]);
    await run(SubscriptionRef.set(access, { state: "ended" }));
    expect(await stopped).toEqual(["", ""]);
    expect((await get(link())).status).toBe(410);

    for (const response of open) response.write(block("efgh", "Next"));

    expect(await b.next()).toBe("efgh");
    const ended = b.next();
    await run(SubscriptionRef.set(session, { state: "ended" }));
    expect(await ended).toBe("");
    expect((await get(link("stream", two))).status).toBe(410);
    await expect.poll(() => open.size).toBe(0);
  });

  it("returns 410 when access ends before the station answers", async () => {
    const { get, link, access, requested } = await setup("/slow");
    const response = get(link());

    await requested;
    await run(SubscriptionRef.set(access, { state: "ended" }));
    expect((await response).status).toBe(410);
  });

  it("limits listeners by user and station and frees slots on disconnect", async () => {
    const { get, link, seen } = await setup();
    const users = [first, first, first, "b", "c", "d", "e", "f", "g", "h"];

    const streams = await Promise.all(
      users.map(async (user) => read(await get(link("stream", await issue(user))))),
    );

    expect((await get(link("stream", await issue("i")))).status).toBe(429);
    await streams.at(-1)?.cancel();
    expect((await get(link())).status).toBe(429);
    await expect
      .poll(async () => (await get(link("test", await issue("i", "radiotest")))).status)
      .toBe(200);
    expect(seen).toEqual(["/live"]);
  });

  it("probes without streaming and reports safe upstream errors", async () => {
    const { get, link } = await setup();
    const probe = await issue(first, "radiotest");
    expect((await get(link("stream", probe))).status).toBe(401);
    expect((await get(link("test"))).status).toBe(401);
    expect(await (await get(link("test", probe))).json()).toEqual({ contentType: "audio/mpeg" });

    const empty = await setup("/empty");
    expect((await empty.get(empty.link())).status).toBe(502);

    const denied = await setup("/denied");
    const response = await denied.get(denied.link("test", probe));

    expect(response.status).toBe(451);
    expect(await response.text()).toBe("geo-blocked");
  });

  it.each(["/list.m3u8", "/split-hls"])(
    "rewrites %s and enforces HLS admission and revocation",
    async (path) => {
      const { get, link, seen, access, token } = await setup(path);
      const manifest = await get(link());

      expect(manifest.status).toBe(200);
      expect(manifest.headers.get("content-type")).toContain("application/vnd.apple.mpegurl");
      const text = await manifest.text();
      expect(text.startsWith("#EXTM3U\n")).toBe(true);
      expect(text).not.toContain("secret");
      expect(text).not.toContain("station.test");
      const child = text.split("\n").find((line) => line.startsWith("/media/radio/"));

      if (child === undefined) throw new Error("Missing segment");

      expect((await get(child.replace(token, await issue("user2")))).status).toBe(410);
      const segment = await get(child);
      expect(segment.status).toBe(200);
      expect(await segment.text()).toBe("segment");
      expect(seen).toEqual([path, "/audio.aac?key=secret"]);
      await run(SubscriptionRef.set(access, { state: "ended" }));
      expect((await get(child)).status).toBe(410);
    },
  );

  it("frees idle HLS slots on revocation and never revives the old admission", async () => {
    const { get, link, access } = await setup("/list.m3u8");
    const prior = await run(SubscriptionRef.get(access));

    const start = async () => {
      const response = await get(link("stream", await issue(first)));
      await response.text();

      return response.status;
    };

    const response = await get(link());
    expect(response.status).toBe(200);
    await response.text();
    expect(await Promise.all([start(), start()])).toEqual([200, 200]);
    expect(await start()).toBe(429);
    await run(SubscriptionRef.set(access, { state: "ended" }));
    expect((await get(link())).status).toBe(410);
    await run(SubscriptionRef.set(access, prior));
    expect(await start()).toBe(200);
    expect((await get(link())).status).toBe(410);
  });

  it("allows an early cancellation but stops when Convex clears an expired timer first", async () => {
    const { get, link, access } = await setup("/list.m3u8");
    const prior = await run(SubscriptionRef.get(access));

    if (prior.state !== "live") throw new Error("Expected live station");
    const deadline = Date.now() + 60_000;
    const timed = { ...prior, endsAt: EpochMillis.make(deadline) };
    await run(SubscriptionRef.set(access, timed));
    const text = await (await get(link())).text();
    const child = text.split("\n").find((line) => line.startsWith("/media/radio/"));

    if (child === undefined) throw new Error("Missing segment");

    await run(SubscriptionRef.set(access, { ...prior, checkedAt: deadline - 1 }));
    expect((await get(child)).status).toBe(200);

    const second = deadline + 60_000;
    await run(
      SubscriptionRef.set(access, {
        ...prior,
        checkedAt: deadline,
        endsAt: EpochMillis.make(second),
      }),
    );
    expect((await get(child)).status).toBe(200);
    await run(SubscriptionRef.set(access, { ...prior, checkedAt: second }));
    await expect.poll(async () => (await get(child)).status).toBe(410);
  });

  it("observes a sleep deadline between HLS requests even when the timer is cleared", async () => {
    const { get, link, access } = await setup("/list.m3u8");
    const prior = await run(SubscriptionRef.get(access));

    if (prior.state !== "live") throw new Error("Expected live station");
    const text = await (await get(link())).text();
    const child = text.split("\n").find((line) => line.startsWith("/media/radio/"));

    if (child === undefined) throw new Error("Missing segment");

    await run(SubscriptionRef.set(access, { ...prior, endsAt: EpochMillis.make(Date.now() + 50) }));
    await expect.poll(async () => (await get(child)).status).toBe(410);
    await run(SubscriptionRef.set(access, prior));
    expect((await get(child)).status).toBe(410);
    expect((await get(link())).status).toBe(410);
  });
});
