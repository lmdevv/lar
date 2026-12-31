import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { OutgoingHttpHeaders } from "node:http";
import { connect } from "node:net";
import type { Socket } from "node:net";
import { join } from "node:path";

import { NodeHttpServer, NodeServices } from "@effect/platform-node";
import { Unauthenticated } from "@lar-media/contracts/errors";
import {
  PHOTO_UPLOADS_PATH,
  UPLOAD_CHUNK_BYTES,
  photoUploadPath,
  type UploadFile,
} from "@lar-media/contracts/photo-uploads";
import { originalPath, partPath } from "@lar-media/contracts/photos";
import { serverFunctions } from "@lar-media/contracts/server-functions";
import type { SessionStatus } from "@lar-media/contracts/server-functions";
import { TICKET_TEST_KEYS } from "@lar-media/contracts/ticket-vectors";
import { Bytes, EpochMillis } from "@lar-media/contracts/units";
import {
  Deferred,
  Duration,
  Effect,
  Exit,
  Layer,
  Logger,
  Redacted,
  References,
  Scope,
  SubscriptionRef,
} from "effect";
import { HttpServer } from "effect/http";
import { TestClock } from "effect/testing";
import * as fc from "fast-check";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import * as CoreCallers from "../core/core-callers.ts";
import * as CoreTickets from "../core/core-tickets.ts";
import * as Hardening from "../http/hardening.ts";
import { createNodeServer, serve } from "../http/http-server.ts";
import { limitRequestTime } from "../http/request-time.ts";
import * as StreamOwners from "../playback/stream-owners.ts";
import { makeWorkDir, removeDir } from "../testing/core-host.ts";
import { stream } from "../testing/fake-core.ts";
import { testConfigLayer } from "../testing/test-config.ts";
import * as PhotoMount from "./photo-mount.ts";
import * as PhotoUploadRoutes from "./photo-upload-routes.ts";
import * as PhotoUploads from "./photo-uploads.ts";
import * as Disk from "./testing/disk.ts";
import { beginRequest, draftHeaders } from "./testing/upload-client.ts";
import type { Sending } from "./testing/upload-client.ts";
import { coreOver, DONE, newState, OWNER, storeOver, STRANGER } from "./testing/upload-core.ts";
import type { UploadState } from "./testing/upload-core.ts";

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

/** Runs `step` for each of `items`, one after the other. */
const inTurn = <A>(items: ReadonlyArray<A>, step: (item: A) => Promise<void>): Promise<void> =>
  items.reduce(async (before, item) => {
    await before;
    await step(item);
  }, Promise.resolve());

const HOUR = 3_600_000;

const MIB = 1024 * 1024;

const GIB = 1024 * MIB;

/** Something no log may say. */
const SECRET = "secret1";

const hashOf = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

const fileOf = (uploadId: string, bytes: Uint8Array, size = bytes.length): UploadFile => ({
  uploadId,
  vaultId: "vault1",
  name: "beach.jpg",
  bytes: Bytes.make(size),
  sha256: hashOf(bytes),
});

/** The bearer token each person's requests carry. */
const TOKENS = { owner: OWNER, stranger: STRANGER } as const;

const callers = Layer.succeed(
  CoreCallers.Service,
  CoreCallers.Service.of({
    authorize: (bearer) => {
      const token = Redacted.value(bearer);

      if (token !== "owner" && token !== "stranger") {
        return new Unauthenticated({ message: "Sign in again" });
      }

      return Effect.succeed({
        sessionId: `session-${token}`,
        userId: TOKENS[token],
        role: "member" as const,
        scopes: ["photos:edit"],
        deviceId: null,
      });
    },
  }),
);

interface Settings {
  /** Whether the server's clock moves only when the test moves it. */
  readonly heldClock?: boolean;
  /** How long a request's body may take on routes that do not lift the limit. */
  readonly bodyWithin?: Duration.Duration;
}

/** The upload routes as the service serves them, over the stand-in core `state`. */
const setUp = async (state: UploadState, { heldClock = false, bodyWithin }: Settings = {}) => {
  const scope = await run(Scope.make());
  const workDir = await makeWorkDir("photo-upload-routes-");
  const photosDir = join(workDir, "photos");
  const logged: Array<string> = [];

  onTestFinished(async () => {
    await run(Scope.close(scope, Exit.void));
    await removeDir(workDir);
  });

  const session = await run(
    SubscriptionRef.make<SessionStatus>({
      state: "live",
      endsAt: EpochMillis.make(Date.now() + HOUR),
      guest: false,
    }),
  );

  const core = await run(
    coreOver(state, [
      stream(serverFunctions.sessionStatus, () => SubscriptionRef.changes(session)),
    ]),
  );

  const sockets: Array<Socket> = [];

  const nodeServer = () =>
    (bodyWithin === undefined
      ? createNodeServer()
      : limitRequestTime(createServer({ requestTimeout: 0 }), bodyWithin)
    ).on("connection", (socket) => {
      sockets.push(socket);
    });

  const http = serve(Layer.mergeAll(PhotoUploadRoutes.layer, Hardening.layer)).pipe(
    Layer.provideMerge(
      NodeHttpServer.layer(nodeServer, {
        port: 0,
        host: "127.0.0.1",
        gracefulShutdownTimeout: Duration.millis(100),
      }),
    ),
    Layer.provide(PhotoUploads.layer),
    Layer.provide(PhotoMount.layer),
    Layer.provide(storeOver(state)),
    Layer.provide(
      CoreTickets.layer({
        ticketKeys: Redacted.make(TICKET_TEST_KEYS.k1),
        idle: Duration.seconds(30),
      }),
    ),
    Layer.provide([
      callers,
      StreamOwners.layer,
      core.layer,
      testConfigLayer({ LAR_GUEST_URL: "http://guest.test", PHOTOS_DIR: photosDir }),
      Logger.layer([Logger.map(Logger.formatJson, (line) => logged.push(line))]),
      Layer.succeed(References.MinimumLogLevel, "Debug"),
    ]),
    Layer.provideMerge(heldClock ? TestClock.layer() : Layer.empty),
    Layer.provideMerge(NodeServices.layer),
  );

  const built = await run(Layer.buildWithScope(http, scope));

  const stop = () => run(Scope.close(scope, Exit.void));

  const base = await run(
    HttpServer.addressFormattedWith(Effect.succeed).pipe(Effect.provideContext(built)),
  );

  const send = (
    method: Parameters<typeof beginRequest>[0],
    path: string,
    headers: OutgoingHttpHeaders = {},
  ) => beginRequest(method, `${base}${path}`, { authorization: "Bearer owner", ...headers });

  /** Sends `length` bytes from `offset` as a client of the draft does, of which it has `bytes`. */
  const resumable = (
    path: string,
    bytes: Uint8Array,
    {
      length = bytes.length,
      ...draft
    }: { readonly length?: number; readonly version?: string; readonly offset?: number } = {},
  ): Sending => {
    const sending = send("PATCH", path, draftHeaders(length, draft));

    if (bytes.length === length) sending.to.end(bytes);
    else sending.to.write(bytes);

    return sending;
  };

  const partOf = (uploadId: string) => join(photosDir, partPath(uploadId));

  const sizeOf = async (uploadId: string) =>
    (await Disk.sizeAndTime(partOf(uploadId)).catch(() => ({ size: 0 }))).size;

  return {
    base,
    logged,
    stop,
    send,
    resumable,
    partOf,
    sizeOf,
    /** Waits until `size` bytes of an upload are written. */
    arrived: (uploadId: string, size: number) =>
      vi.waitFor(async () => expect(await sizeOf(uploadId)).toBe(size), {
        timeout: 10_000,
        interval: 5,
      }),
    originalOf: async (upload: UploadFile) =>
      new Uint8Array(await Disk.readBytes(join(photosDir, originalPath(upload)))),
    ask: async (path: string, headers: OutgoingHttpHeaders = {}) => {
      const asking = send("HEAD", path, { "upload-draft-interop-version": "6", ...headers });

      asking.to.end();

      return asking.answer;
    },
    /** Sends a whole request as a client without the draft does. */
    plain: async (path: string, offset: number, bytes: Uint8Array, headers = {}) => {
      const sending = send("PATCH", path, {
        "upload-offset": String(offset),
        "content-length": String(bytes.length),
        ...headers,
      });

      sending.to.end(bytes);

      return sending.answer;
    },
    endSession: () => run(SubscriptionRef.set(session, { state: "ended" })),
    /** Sends a byte on `socket`, the only client's, and waits until the server has it. */
    trickle: async (socket: Socket) => {
      const before = sockets[0]?.bytesRead ?? 0;

      socket.write("x");
      await vi.waitFor(() => {
        expect(sockets[0]?.bytesRead).toBeGreaterThan(before);
      });
    },
    pass: (time: Duration.Input) => Effect.runPromiseWith(built)(TestClock.adjust(time)),
  };
};

const U1 = photoUploadPath("u1");

const NOTHING = new Uint8Array(0);

const speaking = (name: string) => ({ "upload-draft-interop-version": name });

describe("an upload in one request", () => {
  it("takes a file of any size, and writes its bytes as they came", async () => {
    const bytes = randomBytes(3 * UPLOAD_CHUNK_BYTES + 5);
    const upload = fileOf("u1", bytes);
    const { plain, originalOf } = await setUp(newState({ uploads: [upload] }));

    expect(await plain(U1, 0, bytes)).toMatchObject({ status: 200, body: DONE });
    expect(hashOf(await originalOf(upload))).toBe(upload.sha256);
  });

  it.each([
    ["3", { "upload-incomplete": "?1" }, { "upload-incomplete": "?0" }],
    ["4", { "upload-complete": "?0" }, { "upload-complete": "?1" }],
    ["5", { "upload-complete": "?0" }, { "upload-complete": "?1" }],
    ["6", { "upload-complete": "?0" }, { "upload-complete": "?1" }],
  ])("resumes by itself for a client of version %s", async (version, open, ended) => {
    const bytes = randomBytes(300_000);
    const upload = fileOf("u1", bytes);
    const { resumable, arrived, ask, originalOf } = await setUp(newState({ uploads: [upload] }));

    const first = resumable(U1, bytes.subarray(0, 100_000), { length: bytes.length, version });

    await arrived("u1", 100_000);
    expect(first.told).toEqual([
      {
        status: 104,
        headers: { "upload-draft-interop-version": version, location: U1 },
      },
    ]);
    first.to.destroy();

    expect(await ask(U1, { "upload-draft-interop-version": version })).toMatchObject({
      status: 204,
      headers: {
        "upload-draft-interop-version": version,
        "upload-offset": "100000",
        "cache-control": "no-store",
        ...open,
      },
    });

    const rest = resumable(U1, bytes.subarray(100_000), { version, offset: 100_000 });

    expect(await rest.answer).toMatchObject({
      status: 200,
      headers: { "upload-draft-interop-version": version, "upload-offset": "300000", ...ended },
      body: DONE,
    });
    expect(rest.told).toEqual([]);
    expect(hashOf(await originalOf(upload))).toBe(upload.sha256);
  });

  it("counts the offsets of the file's rest from where that starts", async () => {
    const bytes = randomBytes(300_000);
    const upload = fileOf("u1", bytes);

    const { plain, resumable, arrived, ask, originalOf } = await setUp(
      newState({ uploads: [upload] }),
    );

    await plain(U1, 0, bytes.subarray(0, 50_000));

    const path = photoUploadPath("u1", 50_000);
    const first = resumable(path, bytes.subarray(50_000, 120_000), { length: 250_000 });

    await arrived("u1", 120_000);
    expect(first.told[0]?.headers).toMatchObject({ location: `${U1}?from=50000` });
    first.to.destroy();
    expect(await ask(path)).toMatchObject({ headers: { "upload-offset": "70000" } });
    expect(await ask(U1)).toMatchObject({ headers: { "upload-offset": "120000" } });

    // What its body says is of the whole file.
    expect(await resumable(path, bytes.subarray(50_000)).answer).toMatchObject({
      status: 409,
      headers: { "upload-offset": "70000" },
      body: { code: "conflict", offset: 120_000 },
    });
    expect(await ask(photoUploadPath("u1", 200_000))).toMatchObject({ status: 409 });
    expect(await ask(`${U1}?from=x`)).toMatchObject({ status: 400 });

    const rest = resumable(path, bytes.subarray(120_000), { offset: 70_000 });

    expect(await rest.answer).toMatchObject({
      status: 200,
      headers: { "upload-offset": "250000", "upload-complete": "?1" },
    });
    expect(hashOf(await originalOf(upload))).toBe(upload.sha256);
  });

  it("says no offset of a rest that starts after what the server has", async () => {
    const bytes = randomBytes(1000);
    const { plain, resumable } = await setUp(newState({ uploads: [fileOf("u1", bytes)] }));

    await plain(U1, 0, bytes.subarray(0, 100));

    const answer = await resumable(photoUploadPath("u1", 200), bytes.subarray(200)).answer;

    expect(answer).toMatchObject({ status: 409, body: { offset: 100 } });
    expect(answer?.headers).not.toHaveProperty("upload-offset");
  });

  it("takes an offset in digits alone", async () => {
    const { ask, plain } = await setUp(newState({ uploads: [fileOf("u1", randomBytes(3))] }));

    // Each of them would be 0 as a number, which is where this upload is.
    await inTurn(["", " ", "-0", "+0", "0x0", "0e0", "0.0"], async (offset) => {
      expect(await ask(`${U1}?from=${encodeURIComponent(offset)}`), offset).toMatchObject({
        status: 400,
      });
      expect(await plain(U1, 0, NOTHING, { "upload-offset": offset }), offset).toMatchObject({
        status: 400,
      });
    });
    expect(await ask(`${U1}?from=0`)).toMatchObject({ status: 204 });
  });

  it("takes a request for the file's end that goes on and does not say otherwise", async () => {
    const { plain } = await setUp(newState({ uploads: [fileOf("u1", randomBytes(1000))] }));
    const part = randomBytes(100);

    await inTurn(["3", "4", "5", "6"], async (name) => {
      expect(await plain(U1, 0, part, speaking(name)), name).toMatchObject({
        status: 400,
        body: { message: "This file has 1000 bytes, and the chunk ends it before them" },
      });
    });
    expect(await plain(U1, 0, part, { ...speaking("6"), "upload-complete": "?0" })).toMatchObject({
      status: 200,
      body: { kind: "more", offset: 100 },
    });
    // Those of another version, and of none, say nothing by leaving it out.
    expect(await plain(U1, 100, part, speaking("8"))).toMatchObject({ body: { offset: 200 } });
    expect(await plain(U1, 200, part)).toMatchObject({ body: { offset: 300 } });
  });

  it("does not take a request that begins a file and says nothing of its end for all of it", async () => {
    const { send } = await setUp(newState({ uploads: [fileOf("u1", randomBytes(1000))] }));

    const sending = send("PATCH", U1, {
      "upload-draft-interop-version": "6",
      "content-length": "100",
    });

    sending.to.end(randomBytes(100));
    expect(await sending.answer).toMatchObject({
      status: 200,
      headers: { "upload-offset": "100", "upload-complete": "?0" },
      body: { kind: "more", offset: 100 },
    });
  });

  it("starts over from 0 when the bytes are not the file its client named", async () => {
    const { resumable, ask } = await setUp(
      newState({ uploads: [fileOf("u1", randomBytes(1000))] }),
    );

    expect(await resumable(U1, randomBytes(1000)).answer).toMatchObject({
      status: 422,
      headers: { "upload-offset": "0", "upload-complete": "?0" },
    });
    expect(await ask(U1)).toMatchObject({ headers: { "upload-offset": "0" } });
  });

  it("takes a file from a client of another version, which hears nothing of the draft", async () => {
    const bytes = randomBytes(1000);
    const { resumable } = await setUp(newState({ uploads: [fileOf("u1", bytes)] }));
    const sending = resumable(U1, bytes, { version: "8" });
    const answer = await sending.answer;

    expect(answer).toMatchObject({ status: 200, body: DONE });
    expect(sending.told).toEqual([]);
    expect(answer?.headers).not.toHaveProperty("upload-draft-interop-version");
  });

  it("tells a proxy that speaks HTTP/1.0 nothing before the answer", async () => {
    const { base } = await setUp(newState({ uploads: [fileOf("u1", randomBytes(3))] }));
    const socket = connect(Number(new URL(base).port), "127.0.0.1");
    let heard = "";

    socket.on("data", (part) => {
      heard += part.toString("latin1");
    });
    socket.write(
      [
        `PATCH ${U1} HTTP/1.0`,
        "Authorization: Bearer owner",
        "Upload-Draft-Interop-Version: 6",
        "Content-Length: 3",
        "",
        "abc",
      ].join("\r\n"),
    );
    await new Promise((resolve) => {
      socket.on("close", resolve);
    });

    // Not the file its client named, as the last answer says, which is the only one.
    expect(heard.match(/^HTTP\/1\.\d \d+/gmu)).toEqual(["HTTP/1.1 422"]);
  });

  it("answers the photo to the empty request that follows once all bytes are there", async () => {
    const bytes = randomBytes(1000);
    const [held, go] = [await run(Deferred.make<void>()), await run(Deferred.make<void>())];

    const state = newState({
      uploads: [fileOf("u1", bytes)],
      before: {
        commit: Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(go))),
      },
    });

    const { resumable, plain, ask } = await setUp(state);
    const first = resumable(U1, bytes);

    await run(Deferred.await(held));
    first.to.destroy();

    // While the server finishes it, and also after.
    const offset = { headers: { "upload-offset": "1000", "upload-complete": "?0" } };

    expect(await ask(U1)).toMatchObject({ status: 204, ...offset });
    expect(await plain(U1, 1000, NOTHING)).toMatchObject({ status: 423 });

    const last = resumable(U1, NOTHING, { offset: 1000 });

    await run(Deferred.succeed(go, undefined));
    expect(await last.answer).toMatchObject({
      status: 200,
      headers: { "upload-offset": "1000", "upload-complete": "?1" },
      body: DONE,
    });
    expect(await ask(U1)).toMatchObject({ status: 204, ...offset });
    expect(await resumable(U1, NOTHING, { offset: 1000 }).answer).toMatchObject({ body: DONE });
    expect(state.commits).toHaveLength(1);
  });

  it("ends with the exact bytes once, whatever is cut, doubled, and sent again", async () => {
    const state = newState();
    const { base: _, ...server } = await setUp(state);
    let files = 0;

    const step = fc.record({
      /** How much of what is left arrives before the connection is cut, of 1000. */
      share: fc.integer({ min: 0, max: 1000 }),
      drafted: fc.boolean(),
      doubled: fc.boolean(),
      /** Whether the next offset is asked for while the server may still think the last one sends. */
      asks: fc.boolean(),
    });

    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 400_000 }),
        fc.array(step, { maxLength: 6 }),
        async (size, steps) => {
          files += 1;

          const bytes = randomBytes(size);
          const upload = fileOf(`f${String(files)}`, bytes);
          const path = photoUploadPath(upload.uploadId);

          state.uploads = [upload];
          state.commits.length = 0;

          const reached = async (): Promise<number> => {
            const answer = await server.ask(path);

            expect(answer?.status).toBe(204);

            return Number(answer?.headers["upload-offset"]);
          };

          let at = 0;

          await inTurn(steps, async ({ share, drafted, doubled, asks }) => {
            const end = at + Math.floor(((size - at) * share) / 1000);
            const part = bytes.subarray(at, end);

            const sendings = Array.from({ length: doubled ? 2 : 1 }, () => {
              if (drafted) {
                return server.resumable(path, part, { length: size - at, offset: at });
              }

              const sending = server.send("PATCH", path, {
                "upload-offset": String(at),
                "content-length": String(size - at),
              });

              sending.to.write(part);

              return sending;
            });

            await Promise.race([
              ...sendings.map(({ answer }) => answer),
              server.arrived(upload.uploadId, end),
            ]);

            const next = asks ? await reached() : null;

            for (const { to } of sendings) to.destroy();

            const now = next ?? (await reached());

            // Nothing that was promised is lost, and nothing is there that was not sent.
            expect(now).toBeGreaterThanOrEqual(at);
            expect(now).toBeLessThanOrEqual(Math.max(end, at));
            at = now;
          });

          const last = await server.resumable(path, bytes.subarray(at), { offset: at }).answer;

          expect(last).toMatchObject({ status: 200, body: DONE });
          expect(hashOf(await server.originalOf(upload))).toBe(upload.sha256);
          expect(state.commits).toHaveLength(1);
        },
      ),
      { numRuns: 40 },
    );
  }, 60_000);
});

describe("asking how far an upload is", () => {
  it("ends the person's request that still sends, and no one else's", async () => {
    const bytes = randomBytes(300_000);

    const { resumable, send, arrived, ask } = await setUp(
      newState({ uploads: [fileOf("u1", bytes)] }),
    );

    const drafted = resumable(U1, bytes.subarray(0, 100_000), { length: bytes.length });

    await arrived("u1", 100_000);
    expect(await ask(U1, { authorization: "Bearer stranger" })).toMatchObject({ status: 404 });
    expect(await ask(U1, { authorization: "Bearer other" })).toMatchObject({ status: 401 });
    drafted.to.write(bytes.subarray(100_000, 150_000));
    await arrived("u1", 150_000);

    expect(await ask(U1)).toMatchObject({ headers: { "upload-offset": "150000" } });
    // Without an answer, so its client resumes.
    expect(await drafted.answer).toBeNull();

    const plain = send("PATCH", U1, { "upload-offset": "150000", "content-length": "150000" });

    plain.to.write(bytes.subarray(150_000, 200_000));
    await arrived("u1", 200_000);
    expect(await ask(U1)).toMatchObject({ headers: { "upload-offset": "200000" } });
    expect(await plain.answer).toMatchObject({
      status: 409,
      body: { code: "conflict", offset: 200_000 },
    });
  });

  it("closes the connection where an answer would end the upload", async () => {
    const held = await run(Deferred.make<void>());

    const state = newState({
      uploads: [fileOf("u1", randomBytes(1000))],
      before: { open: Deferred.succeed(held, undefined).pipe(Effect.andThen(Effect.never)) },
    });

    const { resumable, ask, pass, stop } = await setUp(state, { heldClock: true });
    const sending = resumable(U1, NOTHING, { offset: 1000 });

    await run(Deferred.await(held));

    /** Asks, and answers once the server waits for the other request, which took its look first. */
    const asking = async () => {
      state.diskId = null;

      const answer = ask(U1);

      await vi.waitFor(() => {
        expect(state.diskId).not.toBeNull();
      });

      return { answer };
    };

    // The request before it does not end.
    const first = await asking();
    let ended = false;

    const heard = first.answer.finally(() => {
      ended = true;
    });

    await vi.waitFor(async () => {
      await pass("20 seconds");
      expect(ended).toBe(true);
    });
    expect(await heard).toBeNull();

    // The server stops.
    const second = await asking();

    await stop();
    expect(await second.answer).toBeNull();
    expect(await sending.answer).toBeNull();
  });

  it("takes no word of a body, and has nothing to get", async () => {
    const { ask, send } = await setUp(newState({ uploads: [fileOf("u1", randomBytes(10))] }));

    await inTurn(["upload-offset", "upload-complete", "upload-incomplete"], async (header) => {
      expect(await ask(U1, { [header]: "0" }), header).toMatchObject({ status: 400 });
    });

    const getting = send("GET", U1);

    getting.to.end();
    expect(await getting.answer).toMatchObject({ status: 404 });
  });
});

/** The body of a refusal: its code, and words for a person. */
const because = (code: string) => {
  const words: unknown = expect.stringMatching(/\w+ \w+/u);

  return { body: { code, message: words } };
};

describe("a refusal", () => {
  it("comes before the body does, and says why", async () => {
    const small = fileOf("u1", randomBytes(1000));
    const large = fileOf("u2", randomBytes(1000), 4 * GIB);
    const state = newState({ uploads: [small, large] });
    const { send, resumable, arrived } = await setUp(state);

    /** Says that `length` bytes come, and sends none before the answer. */
    const refused = async (path: string, length: number, headers: OutgoingHttpHeaders = {}) => {
      const sending = send("PATCH", path, {
        "content-length": String(length),
        "upload-draft-interop-version": "6",
        "upload-complete": "?1",
        ...headers,
      });

      sending.to.flushHeaders();

      const answer = await sending.answer;

      expect(sending.told).toEqual([]);
      sending.to.destroy();

      return answer;
    };

    const U2 = photoUploadPath("u2");

    expect(await refused(U1, GIB)).toMatchObject({ status: 400, ...because("invalid_args") });
    // As long as one photo is, for a client of the draft and for any other.
    expect(await refused(U1, 900, { "upload-offset": "5" })).toMatchObject({
      status: 409,
      body: { offset: 0 },
    });
    expect(
      await refused(U1, 900, { "upload-offset": "5", "upload-draft-interop-version": "8" }),
    ).toMatchObject({ status: 409, body: { offset: 0 } });
    // It ends the file, it says, and does not.
    expect(await refused(U2, GIB)).toMatchObject({ status: 400, ...because("invalid_args") });
    expect(await refused(U2, GIB, { "upload-offset": "5" })).toMatchObject({
      status: 409,
      headers: { "upload-offset": "0" },
      body: { offset: 0 },
    });
    expect(await refused(U2, 4 * GIB, { authorization: "Bearer stranger" })).toMatchObject({
      status: 404,
      ...because("not_found"),
    });
    expect(await refused(U2, 4 * GIB, { authorization: "Bearer other" })).toMatchObject({
      status: 401,
      ...because("unauthenticated"),
    });
    expect(await refused(U2, 4 * GIB, { host: "guest.test" })).toMatchObject({ status: 413 });

    state.look = Effect.succeed(4 * GIB - 1);
    expect(await refused(U2, 4 * GIB)).toMatchObject({
      status: 507,
      headers: { "upload-offset": "0", "upload-complete": "?0" },
      ...because("rate_limited"),
    });

    state.look = Effect.succeed(4 * GIB);

    const sending = resumable(U2, randomBytes(10), { length: 4 * GIB });

    await arrived("u2", 10);
    expect(await refused(U2, 4 * GIB)).toMatchObject({ status: 423, ...because("conflict") });
    sending.to.destroy();
  });

  it("reaches a client that goes on sending", async () => {
    const state = newState({ uploads: [fileOf("u1", randomBytes(1000))] });
    const { send } = await setUp(state);

    const sending = send("PATCH", U1, {
      "upload-offset": "0",
      "content-length": String(GIB),
      connection: "close",
    });

    const part = randomBytes(MIB);

    const pour = () => {
      if (sending.to.destroyed) return;

      sending.to.write(part, () => {
        setTimeout(pour, 5);
      });
    };

    pour();
    // The client asked for the end of the connection with the answer, and one closed at once, under
    // the bytes that still arrive, may take the answer with it.
    expect(await sending.answer).toMatchObject({
      status: 400,
      headers: { connection: "keep-alive" },
      body: { code: "invalid_args" },
    });
  });

  it("lets a chunk of the usual size go by while it moves", async () => {
    const state = newState({ uploads: [fileOf("u1", randomBytes(1000))] });
    const { base, pass, trickle } = await setUp(state, { heldClock: true });
    const socket = connect(Number(new URL(base).port), "127.0.0.1");
    const head = ["Host: x", "Authorization: Bearer owner"];
    let heard = "";

    const closed = new Promise((resolve) => {
      socket.on("close", resolve);
    });

    const answers = (count: number) =>
      vi.waitFor(() => {
        expect(heard.match(/HTTP\/1\.1 409 /gu)).toHaveLength(count);
      });

    const begin = () => {
      socket.write(
        [`PATCH ${U1} HTTP/1.1`, ...head, "Upload-Offset: 5", "Content-Length: 900", "", "x"].join(
          "\r\n",
        ),
      );
    };

    socket.on("data", (part) => {
      heard += part.toString("latin1");
    });
    begin();
    await answers(1);
    // Longer than it may stand still, in all.
    await inTurn([1, 2, 3, 4], async () => {
      await trickle(socket);
      await pass("10 seconds");
    });
    socket.write("x".repeat(895));
    // The connection is well, and takes the next request.
    begin();
    await answers(2);
    // Which stands still.
    await pass("30 seconds");
    await closed;
  });

  it("lets a chunk that was let in and then refused go by for five minutes at most", async () => {
    const state = newState({ uploads: [fileOf("u1", randomBytes(1000))] });
    const { base, arrived, endSession, pass, trickle } = await setUp(state, { heldClock: true });
    const socket = connect(Number(new URL(base).port), "127.0.0.1");
    let heard = "";
    let isOpen = true;

    socket.on("data", (part) => {
      heard += part.toString("latin1");
    });
    socket.on("close", () => {
      isOpen = false;
    });
    socket.write(
      `PATCH ${U1} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer owner\r\nUpload-Offset: 0\r\nContent-Length: 1000\r\n\r\nx`,
    );
    await arrived("u1", 1);
    await endSession();
    await vi.waitFor(() => {
      expect(heard).toMatch(/^HTTP\/1\.1 401 /u);
    });

    await inTurn(
      Array.from({ length: 29 }, (_, index) => index),
      async () => {
        await trickle(socket);
        await pass("10 seconds");
      },
    );
    await trickle(socket);
    expect(isOpen).toBe(true);
    await pass("10 seconds");
    await vi.waitFor(() => {
      expect(isOpen).toBe(false);
    });
  });

  it("keeps the connection of a client whose refused chunk is through", async () => {
    const { base, pass } = await setUp(newState(), { heldClock: true });
    const socket = connect(Number(new URL(base).port), "127.0.0.1");
    const body = Buffer.alloc(UPLOAD_CHUNK_BYTES + 1);
    let heard = "";

    onTestFinished(() => {
      socket.destroy();
    });
    socket.on("data", (part) => {
      heard += part.toString("latin1");
    });

    await inTurn([1, 2], async (count) => {
      socket.write(
        [
          `PATCH ${U1} HTTP/1.1`,
          "Host: x",
          "Authorization: Bearer owner",
          "Upload-Offset: 0",
          `Content-Length: ${String(body.length)}`,
          "",
          "",
        ].join("\r\n"),
      );
      socket.write(body);
      socket.write("GET /nothing HTTP/1.1\r\nHost: x\r\n\r\n");
      // Of the chunk, and of the request after it, which is read once the chunk is through.
      await vi.waitFor(() => {
        expect(heard.match(/HTTP\/1\.1 404 /gu)).toHaveLength(2 * count);
      });
      await pass("1 minute");
    });
  });

  it("closes the connection of a client that never stops sending", async () => {
    const { base, pass } = await setUp(newState({ uploads: [fileOf("u1", randomBytes(1000))] }), {
      heldClock: true,
    });

    const socket = connect(Number(new URL(base).port), "127.0.0.1");
    const part = randomBytes(MIB);
    let heard = "";

    const closed = new Promise((resolve) => {
      socket.on("close", resolve);
    });

    socket.on("error", () => undefined);
    socket.on("data", (answer) => {
      heard += answer.toString("latin1");
    });
    socket.write(
      `PATCH ${U1} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer owner\r\nUpload-Offset: 0\r\nContent-Length: ${String(1000 * GIB)}\r\n\r\n`,
    );

    const pour = () => {
      if (socket.destroyed) return;

      socket.write(part, () => {
        setTimeout(pour, 5);
      });
    };

    pour();
    await vi.waitFor(() => {
      expect(heard).toMatch(/^HTTP\/1\.1 400 /u);
    });
    await pass("5 seconds");
    await closed;
  });
});

describe("an upload that lasts", () => {
  it("goes on while it moves, however slowly, and ends when it stands still", async () => {
    const bytes = randomBytes(300_000);
    const state = newState({ uploads: [fileOf("u1", bytes), fileOf("u2", bytes)] });
    const { resumable, send, arrived, ask, pass } = await setUp(state, { heldClock: true });

    const drafted = resumable(U1, bytes.subarray(0, 100_000), { length: bytes.length });

    const plain = send("PATCH", photoUploadPath("u2"), {
      "upload-offset": "0",
      "content-length": String(bytes.length),
    });

    plain.to.write(bytes.subarray(0, 100_000));
    await Promise.all([arrived("u1", 100_000), arrived("u2", 100_000)]);

    const slowly = Array.from({ length: 20 }, (_, index) => 100_000 + index);

    await inTurn(slowly, async (at) => {
      await pass("29 seconds");
      drafted.to.write(bytes.subarray(at, at + 1));
      plain.to.write(bytes.subarray(at, at + 1));
      await Promise.all([arrived("u1", at + 1), arrived("u2", at + 1)]);
    });

    await pass("30 seconds");
    // Without an answer, so its client resumes.
    expect(await drafted.answer).toBeNull();
    expect(await plain.answer).toMatchObject({ status: 408, body: { code: "internal" } });
    expect(await ask(U1)).toMatchObject({ headers: { "upload-offset": "100020" } });
  });

  it("may take longer than any other request", async () => {
    const bytes = randomBytes(300_000);

    const { resumable, send, arrived } = await setUp(newState({ uploads: [fileOf("u1", bytes)] }), {
      bodyWithin: Duration.seconds(2),
    });

    const sending = resumable(U1, bytes.subarray(0, 100_000), { length: bytes.length });

    await arrived("u1", 100_000);

    // It began later, so once its time is over that of the upload would be as well.
    const other = send("POST", PHOTO_UPLOADS_PATH, { "content-length": "10" });

    other.to.write("1");
    expect(await other.answer).toMatchObject({ status: 408 });
    sending.to.end(bytes.subarray(100_000));
    expect(await sending.answer).toMatchObject({ status: 200, body: DONE });
  }, 30_000);

  it("ends with the session, whose client hears why, and keeps what came", async () => {
    const bytes = randomBytes(300_000);

    const { resumable, arrived, endSession, sizeOf } = await setUp(
      newState({ uploads: [fileOf("u1", bytes)] }),
    );

    const sending = resumable(U1, bytes.subarray(0, 100_000), { length: bytes.length });

    await arrived("u1", 100_000);
    await endSession();
    expect(await sending.answer).toMatchObject({
      status: 401,
      body: { code: "unauthenticated", message: "This sign-in ended" },
    });
    expect(await sizeOf("u1")).toBe(100_000);
  });

  it("ends when the disk fills up, and keeps what came", async () => {
    const bytes = randomBytes(2 * UPLOAD_CHUNK_BYTES);
    const state = newState({ uploads: [fileOf("u1", bytes)] });
    const { resumable, arrived, ask } = await setUp(state);
    const sent = UPLOAD_CHUNK_BYTES - 1000;
    const sending = resumable(U1, bytes.subarray(0, sent), { length: bytes.length });

    await arrived("u1", sent);
    state.look = Effect.succeed(UPLOAD_CHUNK_BYTES - 2000);
    sending.to.write(bytes.subarray(sent, sent + 5000));

    const answer = await sending.answer;

    expect(answer).toMatchObject({
      status: 507,
      headers: { "upload-complete": "?0" },
      body: { code: "rate_limited" },
    });
    state.look = null;
    expect((await ask(U1))?.headers["upload-offset"]).toBe(answer?.headers["upload-offset"]);
    expect(Number(answer?.headers["upload-offset"])).toBeGreaterThanOrEqual(sent);
  });

  it("names no upload in a log", async () => {
    const bytes = randomBytes(300_000);

    const { resumable, arrived, ask, logged } = await setUp(
      newState({ uploads: [fileOf(SECRET, bytes)] }),
    );

    const path = photoUploadPath(SECRET, 0);
    const first = resumable(path, bytes.subarray(0, 100_000), { length: bytes.length });

    await arrived(SECRET, 100_000);
    await ask(`${path}?from=7`);
    await first.answer;
    await resumable(path, bytes.subarray(100_000), { offset: 100_000 }).answer;

    expect(logged.filter((line) => line.includes("/api/photos/uploads/…")).length).toBeGreaterThan(
      1,
    );
    expect(logged.join("\n")).not.toContain(SECRET);
    expect(logged.join("\n")).not.toContain("from=7");
  });
});
