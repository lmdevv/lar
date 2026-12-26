import { createServer } from "node:http";
import { join } from "node:path";

import { NodeHttpServer, NodeServices } from "@effect/platform-node";
import { PhotoId } from "@lar-media/contracts/ids";
import type { VisiblePhoto } from "@lar-media/contracts/models/photos";
import { loadPhotoSeals, photoImagePath } from "@lar-media/contracts/photo-seal";
import type { PhotoFile } from "@lar-media/contracts/photo-seal";
import { originalPath, versionFolder } from "@lar-media/contracts/photos";
import { serverFunctions } from "@lar-media/contracts/server-functions";
import type { SessionStatus } from "@lar-media/contracts/server-functions";
import { loadTicketKeyRing } from "@lar-media/contracts/ticket";
import type { SessionPrincipal, TicketPurpose, TicketResource } from "@lar-media/contracts/ticket";
import { TICKET_TEST_KEYS } from "@lar-media/contracts/ticket-vectors";
import { Bytes, EpochMillis } from "@lar-media/contracts/units";
import { ProtocolError, TransportError } from "@lar-media/sdk/effect";
import type { Platform } from "@lar-media/sdk/effect";
import {
  Cause,
  Duration,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Logger,
  Redacted,
  References,
  Scope,
  Stream,
  SubscriptionRef,
  Tracer,
} from "effect";
import { HttpServer } from "effect/http";
import { describe, expect, it, onTestFinished } from "vitest";

import * as CoreTickets from "../core/core-tickets.ts";
import * as Hardening from "../http/hardening.ts";
import { serve } from "../http/http-server.ts";
import * as StreamOwners from "../playback/stream-owners.ts";
import { makeWorkDir, removeDir } from "../testing/core-host.ts";
import { makeFakeCore, reply, stream } from "../testing/fake-core.ts";
import { testConfigLayer } from "../testing/test-config.ts";
import * as ImageRoutes from "./image-routes.ts";
import * as PhotoStore from "./photo-store.ts";
import * as PhotoVisibility from "./photo-visibility.ts";
import * as Disk from "./testing/disk.ts";

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

const HOUR = 3_600_000;

const MIB = 1024 * 1024;

const VERSION = "batch-0001";

const mine: SessionPrincipal = { userId: "user1", sessionId: "session1" };

/** Someone else, and a guest, each with a live session. */
const theirs: SessionPrincipal = { userId: "user2", sessionId: "session2" };

const guest: SessionPrincipal = { userId: "guest", sessionId: "session3" };

const passFor = async (
  principal: SessionPrincipal,
  {
    purpose = "image",
    resource = { kind: "photos", id: principal.userId },
    now = Date.now(),
  }: { purpose?: TicketPurpose; resource?: TicketResource; now?: number } = {},
): Promise<string> => {
  const keys = await loadTicketKeyRing(TICKET_TEST_KEYS.k1);

  if (!keys.ok) throw keys.error;

  const issued = await keys.value.issuePersonal({
    principal,
    purpose,
    resource,
    now,
    lifetimeMs: HOUR,
  });

  if (!issued.ok) throw issued.error;

  return issued.value.ticket;
};

const sealFor = async ({ sessionId }: SessionPrincipal, file: PhotoFile): Promise<string> => {
  const seals = await loadPhotoSeals(TICKET_TEST_KEYS.k1);

  if (!seals.ok) throw seals.error;

  return seals.value.seal(sessionId, file);
};

const thumbOf = (photoId: string): PhotoFile => ({ photoId, version: VERSION, rendition: "thumb" });

/** The address of `file` as the core gives it to `who`. */
const addressOf = async (file: PhotoFile, who = mine): Promise<string> =>
  photoImagePath({
    ...file,
    seal: await sealFor(who, file),
    ticket: await passFor(who),
  });

type Shown = (file: PhotoVisibility.AskedFile, who: string) => VisiblePhoto | null;

/** Everything `mine` asks for is theirs to see, as pictures the server made. */
const allMine: Shown = (_file, who) => (who === mine.userId ? { kind: "made" } : null);

const original = (
  name: string,
  bytes: number,
  source: Extract<VisiblePhoto, { kind: "original" }>["photo"]["source"],
): VisiblePhoto => ({
  kind: "original",
  photo: {
    photoId: PhotoId.make("photo1"),
    name,
    bytes: Bytes.make(bytes),
    modifiedAt: EpochMillis.make(0),
    source,
  },
});

/** Keeps each span's name, attributes, and what it failed with in `traced`, as an export would. */
const tracingTo = (traced: Array<string>) =>
  Layer.succeed(
    Tracer.Tracer,
    Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);

        span.end = (at, exit) => {
          const failed = Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "";

          traced.push([span.name, ...span.attributes.values(), failed].join(" "));
          end(at, exit);
        };

        return span;
      },
    }),
  );

/** Node's file system, but `opening` runs before each file is opened. */
const filesOpenedAfter = (opening: () => Promise<void>) =>
  Layer.effect(
    FileSystem.FileSystem,
    Effect.map(FileSystem.FileSystem, (fs) => ({
      ...fs,
      open: (path: string, options?: Parameters<FileSystem.FileSystem["open"]>[1]) =>
        Effect.promise(opening).pipe(Effect.andThen(fs.open(path, options))),
    })),
  ).pipe(Layer.provide(NodeServices.layer));

const nothing = async (): Promise<void> => {};

/** Node's server, which hangs up at once on an answer that stopped short of its length. */
const testServer = () => createServer({ keepAliveTimeout: 50 });

/** The photo route over a fake core that shows what `shown` says, and a photos folder of its own. */
const setUp = async (initial: Shown = allMine) => {
  const scope = await run(Scope.make());
  const workDir = await makeWorkDir("photo-images-");
  const photosDir = join(workDir, "photos");
  const libraryRoot = join(workDir, "library");
  const logged: Array<string> = [];
  const traced: Array<string> = [];
  const asked: Array<number> = [];
  let shown = initial;
  let failure: Platform.PlatformError | null = null;
  let beforeReading = nothing;

  onTestFinished(async () => {
    await run(Scope.close(scope, Exit.void));
    await removeDir(workDir);
  });

  await Disk.makeFolder(photosDir);
  await Disk.makeFolder(libraryRoot);

  const endsAt = EpochMillis.make(Date.now() + HOUR);

  const session = await run(
    SubscriptionRef.make<SessionStatus>({ state: "live", endsAt, guest: false }),
  );

  const core = await run(
    makeFakeCore([
      stream(serverFunctions.sessionStatus, ({ userId }) =>
        userId === mine.userId
          ? SubscriptionRef.changes(session)
          : Stream.make({ state: "live" as const, endsAt, guest: userId === guest.userId }).pipe(
              Stream.concat(Stream.never),
            ),
      ),
      reply(serverFunctions.photosVisible, ({ userId, files }) => {
        asked.push(files.length);

        return (
          failure === null
            ? Effect.succeed(files.map((file) => shown(file, userId)))
            : Effect.fail(failure)
        ).pipe(Effect.withSpan("Platform.call"));
      }),
    ]),
  );

  const images = ImageRoutes.layer.pipe(Layer.provide(filesOpenedAfter(() => beforeReading())));

  const http = serve(Layer.mergeAll(images, Hardening.layer)).pipe(
    Layer.provideMerge(NodeHttpServer.layer(testServer, { port: 0, host: "127.0.0.1" })),
    Layer.provide([PhotoStore.layer, PhotoVisibility.layer]),
    Layer.provide(
      CoreTickets.layer({
        ticketKeys: Redacted.make(TICKET_TEST_KEYS.k1),
        idle: Duration.seconds(30),
      }),
    ),
    Layer.provide([
      StreamOwners.layer,
      core.layer,
      testConfigLayer({
        LAR_GUEST_URL: "http://localhost",
        PHOTOS_DIR: photosDir,
        LIBRARY_ROOTS: libraryRoot,
      }),
      Logger.layer([Logger.map(Logger.formatJson, (line) => logged.push(line))]),
      Layer.succeed(References.MinimumLogLevel, "Debug"),
      tracingTo(traced),
    ]),
    Layer.provideMerge(NodeServices.layer),
  );

  const built = await run(Layer.buildWithScope(http, scope));

  const base = await run(
    HttpServer.addressFormattedWith(Effect.succeed).pipe(Effect.provideContext(built)),
  );

  return {
    base,
    photosDir,
    libraryRoot,
    logged,
    traced,
    /** How many files each query asked the core about. */
    asked,
    show: (next: Shown) => {
      shown = next;
    },
    failWith: (next: Platform.PlatformError) => {
      failure = next;
    },
    /** Runs `next` before the bytes of each file are read, after the file was checked. */
    whenReading: (next: () => Promise<void>) => {
      beforeReading = next;
    },
    endSession: () => run(SubscriptionRef.set(session, { state: "ended" })),
    get: (path: string, init: RequestInit = {}) => fetch(`${base}${path}`, init),
    /** Writes a file the server made of a photo. */
    make: (photoId: string, name: string, text: string) =>
      Disk.writeText(join(photosDir, versionFolder(photoId, VERSION), name), text),
  };
};

/** All an answer tells whoever asked, but for when it was sent and the request's own id. */
const toldBy = async (response: Response) => ({
  status: response.status,
  body: await response.text(),
  headers: [...response.headers].filter(([name]) => !["date", "x-request-id"].includes(name)),
});

describe("a photo's address", () => {
  it("answers a picture the browser keeps and asks for again before each use", async () => {
    const { make, get, asked } = await setUp();

    await make("photo1", "thumb.jpg", "a thumb");

    const address = await addressOf(thumbOf("photo1"));
    const first = await get(address);
    const etag = first.headers.get("etag") ?? "";

    expect(first.status).toBe(200);
    expect(await first.text()).toBe("a thumb");
    expect(etag).toMatch(/^"[^"]+"$/u);
    expect(Object.fromEntries(first.headers)).toMatchObject({
      "content-type": "image/jpeg",
      "content-length": "7",
      "cache-control": "private, no-cache",
      "x-content-type-options": "nosniff",
      "content-security-policy": "sandbox; default-src 'none'",
    });

    const again = await get(address, { headers: { "if-none-match": etag } });

    expect(again.status).toBe(304);
    expect(await again.text()).toBe("");
    expect(asked).toEqual([1, 1]);
  });

  it("answers a HEAD as its GET, without the bytes", async () => {
    const { make, get } = await setUp();

    await make("photo1", "thumb.jpg", "a thumb");

    const head = await get(await addressOf(thumbOf("photo1")), { method: "HEAD" });

    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe("7");
    expect(await head.text()).toBe("");
  });

  it("refuses a kept picture once the person may not see the photo", async () => {
    const { make, get, show } = await setUp();

    await make("photo1", "thumb.jpg", "a thumb");

    const address = await addressOf(thumbOf("photo1"));
    const etag = (await get(address)).headers.get("etag") ?? "";

    show(() => null);
    expect((await get(address, { headers: { "if-none-match": etag } })).status).toBe(404);
  });

  it("opens a photo in the album its address names, for as long as the core says so", async () => {
    let lending = true;

    const { make, get, asked } = await setUp(({ albumId }) =>
      lending && albumId === "album1" ? { kind: "made" } : null,
    );

    await make("photo1", "thumb.jpg", "a thumb");

    const address = await addressOf(thumbOf("photo1"));
    const statusIn = async (query: string) => (await get(`${address}${query}`)).status;

    expect(await statusIn("&album=album1")).toBe(200);
    expect(await statusIn("")).toBe(404);
    expect(await statusIn("&album=album2")).toBe(404);
    expect(asked).toEqual([1, 1, 1]);

    // What is no id is refused before the core is asked.
    expect(await statusIn("&album=")).toBe(404);
    expect(await statusIn("&album=..%2Falbum1")).toBe(404);
    expect(asked).toHaveLength(3);

    lending = false;
    expect(await statusIn("&album=album1")).toBe(404);
  });

  it("tells no refusal about a photo from another", async () => {
    const { make, get, asked } = await setUp((file, who) =>
      file.photoId === "gone" ? null : allMine(file, who),
    );

    await make("photo1", "thumb.jpg", "a thumb");
    await make("photo1", "preview.jpg", "a preview");

    const seal = await sealFor(mine, thumbOf("photo1"));
    const ticket = await passFor(mine);
    const copied = { photoId: "photo1", version: VERSION, seal, ticket };

    const others = await passFor(theirs);

    const asCoreGave = await Promise.all([
      // Gone, or another version now, as the core says.
      addressOf(thumbOf("gone")),
      // Someone else's.
      addressOf(thumbOf("photo1"), theirs),
      // The file is not on the disk.
      addressOf(thumbOf("photo2")),
      addressOf({ ...thumbOf("photo1"), rendition: "original" }),
    ]);

    const refused = [
      ...asCoreGave,
      // A copied seal on another rendition, photo, or version, with another's pass, and no seal.
      photoImagePath({ ...copied, rendition: "original" }),
      photoImagePath({ ...copied, rendition: "preview" }),
      photoImagePath({ ...copied, rendition: "thumb", photoId: "photo2" }),
      photoImagePath({ ...copied, rendition: "thumb", version: "batch-0002" }),
      photoImagePath({ ...copied, rendition: "thumb", ticket: others }),
      photoImagePath({ ...copied, rendition: "thumb", seal: "k1.AAAAAAAAAAAAAAAAAAAAAA" }),
      photoImagePath({ ...copied, rendition: "thumb", photoId: "..%2F..%2Fphoto1" }),
      `/photos/image/photo1/${VERSION}/raw/${seal}?ticket=${ticket}`,
    ];

    const told = await Promise.all(refused.map(async (path) => toldBy(await get(path))));

    expect(told.map(({ status }) => status)).toEqual(refused.map(() => 404));
    expect(told).toEqual(refused.map(() => told[0]));
    // Only an address with a good seal is worth a question.
    expect(asked.reduce((sum, count) => sum + count, 0)).toBe(4);
  });

  it("refuses every pass but a live one for the person's own photos", async () => {
    const { make, get, base, asked, endSession } = await setUp();

    await make("photo1", "thumb.jpg", "a thumb");

    const file = thumbOf("photo1");
    const seal = await sealFor(mine, file);
    const withPass = (ticket: string) => get(photoImagePath({ ...file, seal, ticket }));

    const answers = await Promise.all([
      withPass(""),
      withPass("t1.x"),
      withPass(await passFor(mine, { now: Date.now() - 2 * HOUR })),
      withPass(await passFor(mine, { purpose: "play" })),
      withPass(await passFor(mine, { resource: { kind: "photos", id: theirs.userId } })),
      withPass(await passFor(mine, { resource: { kind: "file", id: "file1" } })),
      get(await addressOf(file, guest)),
    ]);

    expect(answers.map(({ status }) => status)).toEqual(answers.map(() => 401));

    const address = await addressOf(file);
    const atGuestDoor = await fetch(`${base.replace("127.0.0.1", "localhost")}${address}`);

    expect(atGuestDoor.status).toBe(404);
    expect(asked).toEqual([]);

    expect((await get(address)).status).toBe(200);
    await endSession();
    expect((await get(address)).status).toBe(401);
  });

  it("answers 503 while the core cannot say", async () => {
    const { make, get, failWith } = await setUp();

    await make("photo1", "thumb.jpg", "a thumb");
    failWith(new TransportError({ operation: "visible", message: "down", cause: null }));

    const answer = await get(await addressOf(thumbOf("photo1")));

    expect([answer.status, answer.headers.get("cache-control")]).toEqual([503, "no-store"]);
  });

  it("sends a video in ranges of at most 8 MiB, each asked about", async () => {
    const { photosDir, get, asked } = await setUp();
    const size = 20 * MIB + 5;

    const bytes = await Disk.writeNumbered(
      join(photosDir, versionFolder("photo1", VERSION), "play.mp4"),
      size,
    );

    const address = await addressOf({ ...thumbOf("photo1"), rendition: "play" });

    /** Asks for `range`, and whether the answer is the file's bytes from `start` up to `end`. */
    const ranged = async (range: string, start: number, end: number) => {
      const answer = await get(address, { headers: { range } });
      const body = Buffer.from(await answer.arrayBuffer());

      return [
        answer.status,
        answer.headers.get("content-range"),
        body.equals(bytes.subarray(start, end)),
      ];
    };

    expect(await ranged("bytes=0-", 0, 8 * MIB)).toEqual([206, `bytes 0-8388607/${size}`, true]);
    expect(await ranged("bytes=8388608-", 8 * MIB, 16 * MIB)).toEqual([
      206,
      `bytes 8388608-16777215/${size}`,
      true,
    ]);
    expect(await ranged("bytes=16777216-", 16 * MIB, size)).toEqual([
      206,
      `bytes 16777216-${size - 1}/${size}`,
      true,
    ]);
    expect(await ranged("bytes=0-1", 0, 2)).toEqual([206, `bytes 0-1/${size}`, true]);
    expect(await ranged("bytes=-5", size - 5, size)).toEqual([
      206,
      `bytes ${size - 5}-${size - 1}/${size}`,
      true,
    ]);
    expect(await ranged(`bytes=${size}-`, size, size)).toEqual([416, `bytes */${size}`, true]);
    expect(asked).toHaveLength(6);
  });

  it("stops an answer on its way when the session ends", async () => {
    const { photosDir, get, endSession } = await setUp();

    await Disk.writeZeros(join(photosDir, versionFolder("photo1", VERSION), "play.mp4"), 256 * MIB);

    const answer = await get(await addressOf({ ...thumbOf("photo1"), rendition: "play" }));
    const reader = answer.body?.getReader();

    expect((await reader?.read())?.done).toBe(false);
    await endSession();

    const rest = async (): Promise<void> => {
      if ((await reader?.read())?.done !== true) await rest();
    };

    await expect(rest()).rejects.toThrow();
  });

  it("answers each of 200 pictures asked for together with its own", async () => {
    const { make, get, asked } = await setUp();
    const photos = Array.from({ length: 200 }, (_, n) => `photo${n}`);

    await Promise.all(photos.map((photoId) => make(photoId, "thumb.jpg", photoId)));

    const addresses = await Promise.all(photos.map((photoId) => addressOf(thumbOf(photoId))));
    const answers = await Promise.all(addresses.map((address) => get(address)));

    expect(await Promise.all(answers.map((answer) => answer.text()))).toEqual(photos);
    expect(asked.reduce((sum, count) => sum + count, 0)).toBe(200);
  });
});

describe("an original", () => {
  const file: PhotoFile = { ...thumbOf("photo1"), rendition: "original" };

  it("of a vault is saved under its owner's name and never run as a page", async () => {
    const { photosDir, get, show, logged } = await setUp();
    const page = `<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`;
    const upload = { vaultId: "vault1", uploadId: "upload1" };

    const name = "Año nuevo's (1).JPG";

    await Disk.writeText(join(photosDir, originalPath({ ...upload, name })), page);
    show(() => original(name, page.length, { kind: "upload", ...upload }));

    const answer = await get(await addressOf(file));

    expect(answer.status).toBe(200);
    expect(await answer.text()).toBe(page);
    expect(Object.fromEntries(answer.headers)).toMatchObject({
      "content-type": "image/jpeg",
      "x-content-type-options": "nosniff",
      "content-security-policy": "sandbox; default-src 'none'",
      "content-disposition": "attachment; filename*=UTF-8''A%C3%B1o%20nuevo%27s%20%281%29.JPG",
    });

    show(() => original("page.html", page.length, { kind: "upload", ...upload }));
    await Disk.writeText(join(photosDir, originalPath({ ...upload, name: "page.html" })), page);

    const html = await get(await addressOf(file));

    expect(html.headers.get("content-type")).toBe("application/octet-stream");

    await Disk.remove(join(photosDir, "originals"));
    expect((await get(await addressOf(file))).status).toBe(404);
    expect(logged.join("\n")).not.toContain("nuevo");
  });

  it("of a library is served only from inside its folder, as the last scan saw it", async () => {
    const { libraryRoot, photosDir, get, show } = await setUp();
    const folder = join(libraryRoot, "family");
    const path = join(folder, "beach.jpg");

    await Disk.writeText(path, "the beach");
    await Disk.writeText(join(photosDir, "secret"), "a secret!");

    const { mtimeMs, size } = await Disk.sizeAndTime(path);

    const at = (where: string, time = mtimeMs) =>
      original("beach.jpg", size, { kind: "file", path: where, mtimeMs: time, folders: [folder] });

    const answer = async (visible: VisiblePhoto) => {
      show(() => visible);
      const got = await get(await addressOf(file));

      return [got.status, await got.text()];
    };

    const link = join(folder, "link.jpg");
    const outside = await Disk.sizeAndTime(join(photosDir, "secret"));

    await Disk.linkTo(join(photosDir, "secret"), link);

    expect(await answer(at(path))).toEqual([200, "the beach"]);
    expect(await answer(at(path, mtimeMs - 1000))).toEqual([404, "No such photo"]);
    expect(await answer(at(link, outside.mtimeMs))).toEqual([404, "No such photo"]);
    expect(await answer(at(join(photosDir, "secret"), outside.mtimeMs))).toEqual([
      404,
      "No such photo",
    ]);
  });

  it("of a library is never another file that its path leads to", async () => {
    const { libraryRoot, photosDir, get, show, whenReading } = await setUp();
    const folder = join(libraryRoot, "family");
    const path = join(folder, "beach.jpg");
    const secret = join(photosDir, "private", "beach.jpg");

    await Disk.writeText(path, "the beach");
    await Disk.writeText(secret, "a secret!");

    const { mtimeMs, size } = await Disk.sizeAndTime(path);

    await Disk.setTime(secret, mtimeMs);
    show(() => original("beach.jpg", size, { kind: "file", path, mtimeMs, folders: [folder] }));

    const address = await addressOf(file);

    const asked = async () => {
      const got = await get(address);

      return [got.status, await got.text()];
    };

    /** What is served when `swap` runs once the original was checked, and then to the next request. */
    const around = async (swap: () => Promise<void>) => {
      whenReading(swap);
      const during = await asked();

      whenReading(nothing);

      return [during, await asked()];
    };

    const away = join(libraryRoot, "away");

    const itselfThenNothing = [
      [200, "the beach"],
      [404, "No such photo"],
    ];

    // The file for a link, then its folder for one, and then the file for another of its size.
    expect(
      await around(async () => {
        await Disk.moveTo(path, away);
        await Disk.linkTo(secret, path);
      }),
    ).toEqual(itselfThenNothing);
    await Disk.moveTo(away, path);
    expect(
      await around(async () => {
        await Disk.moveTo(folder, away);
        await Disk.linkTo(join(photosDir, "private"), folder);
      }),
    ).toEqual(itselfThenNothing);
    await Disk.moveTo(folder, join(libraryRoot, "link"));
    await Disk.moveTo(away, folder);
    expect(
      await around(async () => {
        await Disk.writeText(away, "a mistake");
        await Disk.setTime(away, mtimeMs + 5000);
        await Disk.moveTo(away, path);
      }),
    ).toEqual(itselfThenNothing);
  });

  it("that cannot be read is refused as one that is gone, and the log says why alone", async () => {
    const { libraryRoot, get, show, logged } = await setUp();
    const path = join(libraryRoot, "secret beach.jpg");

    await Disk.writeText(path, "the beach");

    const { mtimeMs, size } = await Disk.sizeAndTime(path);

    show(() =>
      original("secret beach.jpg", size, { kind: "file", path, mtimeMs, folders: [libraryRoot] }),
    );

    const address = await addressOf(file);

    await Disk.setMode(path, 0o000);

    const denied = await toldBy(await get(address));

    await Disk.remove(path);

    const gone = await toldBy(await get(address));

    expect(gone.status).toBe(404);
    expect(denied).toEqual(gone);

    const reasons = logged.flatMap((line) =>
      line.includes("PhotoImages.no_original")
        ? [/"reason":"(?<reason>[^"]+)"/u.exec(line)?.groups?.["reason"]]
        : [],
    );

    expect(reasons).toEqual(["permission-denied", "moved"]);
    expect(logged.join("\n")).not.toContain("beach");
  });

  it("whose place a named pipe took is refused at once", async () => {
    const { libraryRoot, get, show } = await setUp();
    const path = join(libraryRoot, "pipe.jpg");

    await Disk.makePipe(path);

    // An opening that waited would keep the test process from ending.
    onTestFinished(() => Disk.releasePipe(path));

    const { mtimeMs, size } = await Disk.sizeAndTime(path);

    show(() => original("pipe.jpg", size, { kind: "file", path, mtimeMs, folders: [libraryRoot] }));

    const answer = await get(await addressOf(file), { signal: AbortSignal.timeout(1000) });

    expect(answer.status).toBe(404);
  });

  it("stays open until its answer is sent, or whoever asked leaves", async () => {
    const { libraryRoot, get, show } = await setUp();
    const path = join(libraryRoot, "long.mov");

    await Disk.writeZeros(path, 32 * MIB);

    const { mtimeMs, size } = await Disk.sizeAndTime(path);

    show(() => original("long.mov", size, { kind: "file", path, mtimeMs, folders: [libraryRoot] }));

    const address = await addressOf(file);
    const allClosed = () => expect.poll(() => Disk.openIn(libraryRoot)).toBe(0);
    const whole = await get(address);

    expect(await Disk.openIn(libraryRoot)).toBeGreaterThan(0);
    expect((await whole.arrayBuffer()).byteLength).toBe(size);
    await allClosed();

    const range = await get(address, { headers: { range: `bytes=${MIB}-${16 * MIB}` } });

    expect(range.status).toBe(206);
    expect(await Disk.openIn(libraryRoot)).toBeGreaterThan(0);
    expect((await range.arrayBuffer()).byteLength).toBe(15 * MIB + 1);
    await allClosed();

    const left = await get(address);
    const reader = left.body?.getReader();

    expect((await reader?.read())?.done).toBe(false);
    expect(await Disk.openIn(libraryRoot)).toBeGreaterThan(0);
    await reader?.cancel();
    await allClosed();

    const etag = whole.headers.get("etag") ?? "";

    expect((await get(address, { method: "HEAD" })).status).toBe(200);
    expect((await get(address, { headers: { "if-none-match": etag } })).status).toBe(304);
    await allClosed();
  });

  it("resumes to its end, however much is left", async () => {
    const { photosDir, get, show } = await setUp();
    const upload = { vaultId: "vault1", uploadId: "upload1" };
    const size = 20 * MIB;

    const bytes = await Disk.writeNumbered(
      join(photosDir, originalPath({ ...upload, name: "a.mov" })),
      size,
    );

    show(() => original("a.mov", size, { kind: "upload", ...upload }));

    const rest = await get(await addressOf(file), { headers: { range: `bytes=${MIB}-` } });

    expect([rest.status, rest.headers.get("content-range")]).toEqual([
      206,
      `bytes ${MIB}-${size - 1}/${size}`,
    ]);
    expect(Buffer.from(await rest.arrayBuffer()).equals(bytes.subarray(MIB))).toBe(true);
  });
});

describe("the server's logs and traces", () => {
  it("say nothing of a photo, whatever becomes of a request for one", async () => {
    const { photosDir, get, show, failWith, endSession, logged, traced } = await setUp();
    const upload = { vaultId: "vault1", uploadId: "upload1" };
    const name = "surprise party.mov";
    const file: PhotoFile = { ...thumbOf("photo1"), rendition: "original" };
    const size = 256 * MIB;
    const address = await addressOf(file);

    const send = async (path: string) => {
      const answer = await get(path);

      await answer.body?.cancel();

      return answer.status;
    };

    await Disk.writeZeros(join(photosDir, originalPath({ ...upload, name })), size);
    show(({ rendition }) =>
      rendition === "original"
        ? original(name, size, { kind: "upload", ...upload })
        : { kind: "made" },
    );

    // Its session ends in the middle of one, and the client leaves another.
    const cut = await get(address);
    const spelled = address.replace("/photos/image", "/Photos//%69mage");

    expect([await send(address), await send(spelled)]).toEqual([200, 200]);
    expect(await send(await addressOf(thumbOf("photo2")))).toBe(404);

    failWith(
      new ProtocolError({ operation: "visible", message: `no ${name}`, cause: new Error(name) }),
    );
    expect(await send(address)).toBe(503);

    await endSession();
    await expect(cut.arrayBuffer()).rejects.toThrow();
    await expect.poll(() => logged.join("\n")).toContain("HttpServer.handler_died");
    expect(await send(address)).toBe(401);

    const told = [...logged, ...traced].join("\n");

    expect(traced.length).toBeGreaterThan(0);
    expect(told).toContain("/photos/image/…");
    expect(told).toContain("ProtocolError");

    const seal = (/k1\.[\w-]{22}/u.exec(address) ?? [""])[0];

    for (const secret of [name, encodeURIComponent(name), "photo1", "photo2", VERSION, seal]) {
      expect(told).not.toContain(secret);
    }
  });
});
