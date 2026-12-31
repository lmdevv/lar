import { createHash, randomBytes } from "node:crypto";
import { request } from "node:http";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import { HealthResponse, MEDIA_ROUTES } from "@lar-media/contracts/media-playback";
import { photoImagePath, photoRenditions } from "@lar-media/contracts/photo-seal";
import {
  PHOTO_UPLOADS_PATH,
  PhotoFile,
  UPLOAD_CHUNK_BYTES,
  UploadProgress,
  UploadStart,
  photoUploadPath,
} from "@lar-media/contracts/photo-uploads";
import { originalPath, partPath } from "@lar-media/contracts/photos";
import { Bytes, EpochMillis } from "@lar-media/contracts/units";
import { PhotoUploads } from "@lar-media/sdk/effect";
import { Effect, Exit, Option, Redacted, Schema, Scope } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import * as Disk from "../photos/testing/disk.ts";
import {
  cornerPicture,
  livePair,
  noisyVideo,
  photoToolsAvailable,
  tag,
} from "../photos/testing/photo-fixtures.ts";
import { canMountDisks } from "../photos/testing/small-disk.ts";
import { beginRequest, draftHeaders } from "../photos/testing/upload-client.ts";
import { freePort, makeWorkDir, removeDir, ticketKeysText } from "../testing/core-host.ts";
import {
  core,
  eventually,
  issueServiceKey,
  keyIn,
  makePhotosFolder,
  personIn,
  runHost,
} from "../testing/core-stack.ts";
import type { Person } from "../testing/core-stack.ts";
import { buildService, startMedia, waitForBody } from "../testing/stack-processes.ts";
import type { MediaProcess } from "../testing/stack-processes.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(effect);

const decodeHealth = Schema.decodeUnknownOption(Schema.fromJsonString(HealthResponse));

const MIB = 1024 * 1024;

const FREE_MIN_KIB = 2 * 1024 * 1024;

/** Something no log, job, or error may say. */
const SECRET = "secret";

let scope: Scope.Closeable;

let workDir = "";

let admin: Person;

let serviceKey: Redacted.Redacted;

/** A server with its own photos folder, that a test can kill and start again. */
interface Server {
  readonly baseUrl: string;
  readonly photosDir: string;
  /** Ends it at once, or as `signal` says. */
  readonly kill: (signal?: NodeJS.Signals) => Promise<void>;
  readonly start: () => Promise<void>;
  readonly logs: () => string;
  readonly pid: () => number;
}

const servers: Array<Server> = [];

/**
 * A server's own disk of that many KiB at its photos folder, or at a folder in there; without a
 * size, a second mount of the disk the folder is on.
 */
interface OwnDisk {
  readonly kibibytes?: number;
  readonly at?: string;
}

const newServer = async (name: string, disk?: OwnDisk): Promise<Server> => {
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${String(port)}`;
  const root = join(workDir, name);
  const photosDir = join(root, "photos state");
  const logged: Array<string> = [];

  const diskDir = join(photosDir, disk?.at ?? "");

  await makePhotosFolder(photosDir);
  await Disk.makeFolder(diskDir);
  await Disk.makeFolder(root, "library");

  let media: MediaProcess | null = null;

  const server: Server = {
    baseUrl,
    photosDir,
    kill: async (signal = "SIGKILL") => {
      if (media === null) return;

      await media.stop(signal);
      logged.push(media.logs());
      media = null;
    },
    start: async () => {
      media = startMedia(
        {
          CONVEX_URL: core?.url ?? "",
          LAR_SERVICE_API_KEY: Redacted.value(serviceKey),
          LAR_TICKET_KEYS: ticketKeysText(),
          PORT: String(port),
          HOST: "127.0.0.1",
          LAR_BASE_URL: baseUrl,
          LAR_GUEST_URL: "http://guest.example.test",
          LIBRARY_ROOTS: join(root, "library"),
          DATA_DIR: join(root, "data"),
          TRANSCODE_DIR: join(root, "transcode"),
          BACKUP_DIR: join(root, "backups"),
          PHOTOS_DIR: photosDir,
          MIN_FREE_TRANSCODE_MB: "1",
          HARDWARE_ACCELERATION: "none",
          LOG_LEVEL: "debug",
        },
        disk === undefined ? undefined : { ...disk, folder: diskDir },
      );

      await waitForBody(
        `${baseUrl}${MEDIA_ROUTES.health}`,
        (text) =>
          decodeHealth(text).pipe(
            Option.filter((health) => health.backend === "connected"),
            Option.getOrUndefined,
          ),
        60_000,
      );
    },
    logs: () => [...logged, media?.logs() ?? ""].join("\n"),
    pid: () => media?.child.pid ?? 0,
  };

  servers.push(server);
  await server.start();

  return server;
};

const person = (): Promise<Person> => personIn(scope, "member", "keeper");

const hashOf = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

const NOW = EpochMillis.make(Date.UTC(2024, 4, 3, 12));

const fileOf = (bytes: Uint8Array, name = `${SECRET}.jpg`): PhotoFile =>
  PhotoFile.make({ name, bytes: Bytes.make(bytes.length), sha256: hashOf(bytes), modifiedAt: NOW });

/** Whoever a request is signed as: a person, or a key of theirs. */
type Caller = Pick<Person, "platform">;

const bearerOf = async (who: Caller): Promise<string> =>
  Option.match(await run(who.platform.session.accessToken), {
    onNone: () => "none",
    onSome: Redacted.value,
  });

interface Answer {
  readonly status: number;
  readonly body: unknown;
}

const answerOf = async (response: Response): Promise<Answer> => {
  const body: unknown = await response.json();

  return { status: response.status, body };
};

const startOf = async (
  server: Server,
  who: Caller,
  file: Readonly<Record<string, Schema.Json>> | PhotoFile,
): Promise<Answer> =>
  answerOf(
    await fetch(`${server.baseUrl}${PHOTO_UPLOADS_PATH}`, {
      method: "POST",
      headers: { authorization: `Bearer ${await bearerOf(who)}` },
      body: JSON.stringify(file),
    }),
  );

const begin = async (server: Server, who: Person, file: PhotoFile) => {
  const started = Schema.decodeUnknownSync(UploadStart)((await startOf(server, who, file)).body);

  if (started.kind === "have") throw new Error("The vault has this file");

  return started;
};

const chunk = async (
  server: Server,
  who: Caller,
  uploadId: string,
  offset: number,
  bytes: Uint8Array<ArrayBuffer>,
): Promise<Answer> =>
  answerOf(
    await fetch(`${server.baseUrl}${photoUploadPath(uploadId)}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${await bearerOf(who)}`, "upload-offset": String(offset) },
      body: bytes,
    }),
  );

const NOTHING = new Uint8Array(new ArrayBuffer(0));

const cancel = async (server: Server, who: Caller, uploadId: string): Promise<Answer> =>
  answerOf(
    await fetch(`${server.baseUrl}${photoUploadPath(uploadId)}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${await bearerOf(who)}` },
    }),
  );

/** Sends a file's first bytes, and its last once `finish` is called; the server waits between. */
const slowChunk = async (
  server: Server,
  who: Caller,
  uploadId: string,
  bytes: Uint8Array<ArrayBuffer>,
): Promise<{ readonly finish: () => Promise<Answer> }> => {
  const sending = request(`${server.baseUrl}${photoUploadPath(uploadId)}`, {
    method: "PATCH",
    headers: {
      authorization: `Bearer ${await bearerOf(who)}`,
      "upload-offset": "0",
      "content-length": String(bytes.length),
    },
  });

  const answered = new Promise<Answer>((resolve, reject) => {
    sending.on("error", reject);
    sending.on("response", (response) => {
      const parts: Array<Buffer> = [];

      response.on("data", (part: Buffer) => parts.push(part));
      response.on("end", () => {
        const body: unknown = JSON.parse(Buffer.concat(parts).toString("utf8"));

        resolve({ status: response.statusCode ?? 0, body });
      });
    });
  });

  sending.write(bytes.subarray(0, -1));

  // The server asked the core for the upload before it wrote the first of these.
  await eventually(
    "the chunk to arrive",
    async () => {
      const { size } = await Disk.sizeAndTime(join(server.photosDir, partPath(uploadId))).catch(
        () => ({ size: 0 }),
      );

      return size > 0 ? Option.some(true) : Option.none();
    },
    10_000,
    10,
  );

  return {
    finish: () => {
      sending.end(bytes.subarray(-1));

      return answered;
    },
  };
};

/** Begins to send all of a file from `offset` on, as an iPhone does. */
const beginRest = async (
  server: Server,
  who: Caller,
  uploadId: string,
  length: number,
  offset?: number,
) => {
  const headers = draftHeaders(length, offset === undefined ? {} : { offset });

  return beginRequest("PATCH", `${server.baseUrl}${photoUploadPath(uploadId)}`, {
    authorization: `Bearer ${await bearerOf(who)}`,
    ...headers,
  });
};

/** How many bytes the server has, asked as an iPhone does after it lost its connection. */
const offsetOf = async (server: Server, who: Caller, uploadId: string): Promise<number> => {
  const asking = beginRequest("HEAD", `${server.baseUrl}${photoUploadPath(uploadId)}`, {
    authorization: `Bearer ${await bearerOf(who)}`,
    "upload-draft-interop-version": "6",
  });

  asking.to.end();

  const answer = await asking.answer;

  expect(answer?.status).toBe(204);

  return Number(answer?.headers["upload-offset"]);
};

/** Waits until an upload has more than `size` bytes on the disk. */
const pastSize = (path: string, size: number) =>
  eventually(
    "bytes to arrive",
    async () => {
      const found = await Disk.sizeAndTime(path).catch(() => ({ size: 0 }));

      return found.size > size ? Option.some(found.size) : Option.none();
    },
    60_000,
    5,
  );

/** How far an upload is, asked with an empty chunk; its receipt when it is done. */
const progressOf = async (server: Server, who: Person, uploadId: string) =>
  Schema.decodeUnknownSync(UploadProgress)((await chunk(server, who, uploadId, 0, NOTHING)).body);

/** Uploads a file as every client of the SDK does, through whatever happens to the server. */
const uploading = (server: Server, who: Person, bytes: Uint8Array<ArrayBuffer>, name?: string) =>
  PhotoUploads.upload(
    { url: server.baseUrl, bearer: who.platform.session.accessToken },
    fileOf(bytes, name),
    (start, end) => Effect.succeed(bytes.subarray(start, end)),
  );

const upload = (...args: Parameters<typeof uploading>) => run(uploading(...args));

const noise = (length: number): Uint8Array<ArrayBuffer> => {
  const bytes = new Uint8Array(new ArrayBuffer(length));

  for (let at = 0; at < length; at += 65_536) {
    bytes.set(randomBytes(Math.min(65_536, length - at)), at);
  }

  return bytes;
};

const userIdOf = async (who: Person) =>
  (await run(who.platform.core.auth.sessions.current())).userId;

const vaultOf = async (who: Person) =>
  runHost("photos/probe:vault", { ownerId: await userIdOf(who) }, Schema.String);

const shelf = async (who: Person, name: "timeline" | "trash" = "timeline") =>
  (
    await run(
      who.platform.photos.timeline.page({
        shelf: name,
        paginationOpts: { numItems: 200, cursor: null },
      }),
    )
  ).page;

/** Every file under a server's photos folder, by its path in it. */
const filesUnder = async (server: Server, folder = ""): Promise<ReadonlyArray<string>> => {
  const names = await Disk.namesIn(server.photosDir, folder);

  const below = await Promise.all(
    names.map(async (name) => {
      const path = folder === "" ? name : `${folder}/${name}`;
      const inside = await filesUnder(server, path);

      return inside.length === 0 ? [path] : inside;
    }),
  );

  return below.flat();
};

const originalsOf = async (server: Server, vaultId: string) =>
  Disk.namesIn(server.photosDir, "originals", vaultId);

const settle = async (uploadIds: ReadonlyArray<string>): Promise<void> => {
  await runHost("photos/probe:elapse", { uploadIds: [...uploadIds] }, Schema.Null);
  await runHost("photos/leftovers:sweep", {}, Schema.Null);
};

/** A picture of its own with bytes no other has. */
const newPicture = async (): Promise<Uint8Array<ArrayBuffer>> => {
  const path = join(workDir, `${crypto.randomUUID()}.jpg`);

  await cornerPicture(path, 640, 480);
  await tag(path, [`-Artist=${crypto.randomUUID()}`]);

  return new Uint8Array(await Disk.readBytes(path));
};

const mountable = await canMountDisks();

// Set where these tests must run, so a machine that cannot run them does not pass for one that did.
if (!mountable && process.env["LAR_REQUIRE_SMALL_DISK"] === "1") {
  throw new Error("a disk cannot be mounted in a namespace");
}

describe.skipIf(core === undefined || !(await photoToolsAvailable()))(
  "uploads into a vault",
  { timeout: 180_000 },
  () => {
    let server: Server;

    beforeAll(async () => {
      buildService();
      scope = await run(Scope.make());
      workDir = await makeWorkDir("media-uploads-stack-");
      admin = await personIn(scope, "admin");
      serviceKey = await issueServiceKey();
      server = await newServer("main");
    }, 180_000);

    afterAll(async () => {
      await Promise.all(servers.map((each) => each.kill()));
      await run(Scope.close(scope, Exit.void));
      await removeDir(workDir);
    }, 60_000);

    it("makes a photo of a file, reads it, and keeps its bytes as they came", async () => {
      const who = await person();
      const bytes = await newPicture();
      const done = await upload(server, who, bytes, `../../etc/${SECRET}.jpg`.split("/").at(-1));

      expect(done).toMatchObject({ had: false, restored: false });

      const photo = await eventually("the photo to be read", async () =>
        Option.fromNullishOr((await shelf(who)).find((each) => each.state === "ready")),
      );

      expect(photo).toMatchObject({ id: done.photoId, width: 640, height: 480 });

      const vaultId = await vaultOf(who);
      const [name = "", ...others] = await originalsOf(server, vaultId);
      const kept = join(server.photosDir, "originals", vaultId, name);

      expect(others).toEqual([]);
      expect(name).toMatch(/^[0-9a-z]+\.jpg$/u);
      expect(hashOf(await Disk.readBytes(kept))).toBe(hashOf(bytes));
      expect(await Disk.namesIn(server.photosDir, "incoming")).toEqual([]);
      expect((await startOf(server, who, fileOf(bytes))).body).toEqual({
        kind: "have",
        photoId: done.photoId,
        restored: false,
      });
      expect(await upload(server, who, bytes)).toEqual({ ...done, had: true });
    });

    it("shows what a person uploaded to them alone", async () => {
      const [who, other] = await Promise.all([person(), person()]);
      const clip = join(workDir, "clip.mp4");

      await noisyVideo(clip, 1);

      const files = {
        image: await newPicture(),
        video: new Uint8Array(await Disk.readBytes(clip)),
      };

      await upload(server, who, files.image, `${SECRET}.jpg`);
      await upload(server, who, files.video, `${SECRET}.mp4`);

      const photos = await eventually("both to be read, and the video's copy made", async () => {
        const read = await Promise.all(
          (await shelf(who)).map(({ id }) => run(who.platform.photos.assets.get({ photoId: id }))),
        );

        return read.every(({ kind, seals }) => seals[kind === "video" ? "play" : "thumb"] !== null)
          ? Option.some(read)
          : Option.none();
      });

      const tickets = await Promise.all(
        [who, other, admin].map(
          async ({ platform }) => (await run(platform.photos.images.pass())).ticket,
        ),
      );

      const shown = photos.flatMap(({ id, version, kind, seals }) =>
        photoRenditions.map(async (rendition) => {
          const seal = seals[rendition];

          if (seal === null) return `${kind} has no ${rendition}`;

          const [mine, ...others] = await Promise.all(
            tickets.map((ticket) =>
              fetch(
                `${server.baseUrl}${photoImagePath({ photoId: id, version, rendition, seal, ticket })}`,
              ),
            ),
          );

          const bytes = new Uint8Array((await mine?.arrayBuffer()) ?? NOTHING);

          expect(mine?.status).toBe(200);
          expect(others.map(({ status }) => status)).toEqual([404, 404]);
          expect(hashOf(bytes) === hashOf(files[kind])).toBe(rendition === "original");

          return `${kind} ${rendition}`;
        }),
      );

      expect((await Promise.all(shown)).toSorted()).toEqual([
        "image has no play",
        "image original",
        "image preview",
        "image thumb",
        "video original",
        "video play",
        "video preview",
        "video thumb",
      ]);
    });

    it("goes on after it was killed in the middle of a chunk", async () => {
      const who = await person();
      const bytes = noise(20 * MIB);
      const { uploadId } = await begin(server, who, fileOf(bytes));

      // One byte short of a chunk, so the server waits for the rest when it is killed.
      const sending = request(`${server.baseUrl}${photoUploadPath(uploadId)}`, {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${await bearerOf(who)}`,
          "upload-offset": "0",
          "content-length": String(UPLOAD_CHUNK_BYTES),
        },
      });

      sending.on("error", () => undefined);
      sending.write(bytes.subarray(0, UPLOAD_CHUNK_BYTES - 1));

      const part = join(server.photosDir, partPath(uploadId));

      await eventually(
        "some of the chunk to arrive",
        async () => {
          const { size } = await Disk.sizeAndTime(part).catch(() => ({ size: 0 }));

          return size > MIB ? Option.some(size) : Option.none();
        },
        10_000,
        10,
      );

      await server.kill();
      await server.start();

      const progress = await progressOf(server, who, uploadId);
      const { size } = await Disk.sizeAndTime(part);

      expect(progress).toEqual({ kind: "more", offset: size });
      expect(size).toBeGreaterThan(MIB);

      const again = await begin(server, who, fileOf(bytes));

      expect(again).toMatchObject({ uploadId, offset: size });
      expect(await upload(server, who, bytes)).toMatchObject({ had: false });

      const vaultId = await vaultOf(who);
      const path = originalPath({ vaultId, uploadId, name: `${SECRET}.jpg` });

      expect(hashOf(await Disk.readBytes(join(server.photosDir, path)))).toBe(hashOf(bytes));
    });

    it("takes a large file in one request, through a kill and a stop, in little memory", async () => {
      const who = await person();
      const [block, blocks] = [noise(8 * MIB), 100];
      const size = blocks * block.length;

      /** The file's bytes in the block at `index`, each its own. */
      const blockAt = (index: number) => {
        const own = new Uint8Array(block);

        new DataView(own.buffer).setUint32(0, index);

        return own;
      };

      function* from(offset: number, until = size) {
        for (let at = offset; at < until; at += block.length - (at % block.length)) {
          const start = at % block.length;

          yield blockAt(Math.floor(at / block.length)).subarray(start, start + until - at);
        }
      }

      const hash = createHash("sha256");

      for (const part of from(0)) hash.update(part);

      const sha256 = hash.digest("hex");

      const file = PhotoFile.make({
        name: `${SECRET}.mp4`,
        bytes: Bytes.make(size),
        sha256,
        modifiedAt: NOW,
      });

      const { uploadId } = await begin(server, who, file);
      const part = join(server.photosDir, partPath(uploadId));
      const memory: Array<number> = [];

      /** Begins to send the rest of the file, and once a fifth of the file came, ends the server. */
      const stoppedAt = async (offset: number | undefined, end: NodeJS.Signals) => {
        const sending = await beginRest(server, who, uploadId, size - (offset ?? 0), offset);
        const before = await Disk.memoryOf(server.pid());
        const until = (offset ?? 0) + size / 5;

        await pipeline(Readable.from(from(offset ?? 0, until)), sending.to, { end: false });
        await pastSize(part, until - 1);
        memory.push((await Disk.memoryOf(server.pid())) - before);
        await server.kill(end);
        expect(await sending.answer).toBeNull();
        await server.start();

        return offsetOf(server, who, uploadId);
      };

      const killed = await stoppedAt(undefined, "SIGKILL");

      expect(killed).toBe(size / 5);

      const stopped = await stoppedAt(killed, "SIGTERM");

      expect(stopped).toBe((2 * size) / 5);

      const last = await beginRest(server, who, uploadId, size - stopped, stopped);

      await pipeline(Readable.from(from(stopped)), last.to);
      expect(await last.answer).toMatchObject({
        status: 200,
        headers: { "upload-offset": String(size), "upload-complete": "?1" },
        body: { kind: "done", had: false },
      });

      const path = originalPath({ vaultId: await vaultOf(who), uploadId, name: file.name });

      expect(await Disk.hashOf(join(server.photosDir, path))).toBe(sha256);
      // Each time 160 MiB came, and less than half of them was in memory.
      expect(Math.max(...memory)).toBeLessThan(80 * MIB);
    });

    it("ends a request that lasts with its session, whichever way that ends", async () => {
      const bytes = noise(2 * MIB);

      const { users } = admin.platform.core.accounts;

      const endedBy = async (who: Person, end: (who: Person) => Promise<null>) => {
        const { uploadId } = await begin(server, who, fileOf(bytes));
        const sending = await beginRest(server, who, uploadId, bytes.length);

        sending.to.write(bytes.subarray(0, MIB));
        await pastSize(join(server.photosDir, partPath(uploadId)), MIB - 1);
        await end(who);
        expect(await sending.answer).toMatchObject({
          status: 401,
          headers: { "upload-offset": String(MIB) },
          body: { code: "unauthenticated" },
        });

        return uploadId;
      };

      const [signsOut, everywhere, suspended] = await Promise.all([person(), person(), person()]);

      const uploadIds = await Promise.all([
        endedBy(signsOut, async (who) => {
          const { sessionId } = await run(who.platform.core.auth.sessions.current());

          return run(who.platform.core.auth.sessions.end({ sessionId }));
        }),
        endedBy(everywhere, (who) =>
          run(who.platform.core.auth.sessions.endAll({ keepCurrent: false })),
        ),
        endedBy(suspended, async (who) => run(users.suspend({ userId: await userIdOf(who) }))),
      ]);

      await settle(uploadIds);
      // One sweep has the core forget them, and a later one deletes the files nobody has.
      await eventually("what came of them to be deleted", async () => {
        await settle([]);

        return (await Disk.namesIn(server.photosDir, "incoming")).length === 0
          ? Option.some(true)
          : Option.none();
      });
    });

    it("finishes once however often it is killed while finishing", async () => {
      const who = await person();
      const vaultId = await vaultOf(who);

      const killedAfter = async (delay: number, before: number): Promise<void> => {
        const bytes = noise(24 * MIB);
        const { uploadId } = await begin(server, who, fileOf(bytes));
        const part = join(server.photosDir, partPath(uploadId));

        await chunk(server, who, uploadId, 0, bytes.subarray(0, 8 * MIB));
        await chunk(server, who, uploadId, 8 * MIB, bytes.subarray(8 * MIB, 16 * MIB));

        const last = chunk(server, who, uploadId, 16 * MIB, bytes.subarray(16 * MIB)).catch(
          () => null,
        );

        await eventually(
          "all bytes to arrive",
          async () => {
            const { size } = await Disk.sizeAndTime(part).catch(() => ({ size: 0 }));
            const originals = await originalsOf(server, vaultId);

            return size === bytes.length || originals.length > before
              ? Option.some(true)
              : Option.none();
          },
          10_000,
          1,
        );
        await new Promise((resolve) => setTimeout(resolve, delay));
        await server.kill();
        await last;
        await server.start();

        const done = await progressOf(server, who, uploadId);

        expect(done).toMatchObject({ kind: "done", had: false });
        expect(await progressOf(server, who, uploadId)).toEqual(done);
        expect(await shelf(who)).toHaveLength(before + 1);
        expect(await originalsOf(server, vaultId)).toHaveLength(before + 1);
        expect(await Disk.namesIn(server.photosDir, "incoming")).toEqual([]);
      };

      await [0, 20, 40, 60, 80, 100, 130, 160].reduce(async (before, delay, index) => {
        await before;
        await killedAfter(delay, index);
      }, Promise.resolve());
    });

    it("goes on from every state a finish that was killed leaves on the disk", async () => {
      const who = await person();
      const vaultId = await vaultOf(who);

      const finishFrom = async (
        arrange: (part: string, original: string) => Promise<void>,
      ): Promise<void> => {
        const bytes = noise(MIB);
        const { uploadId } = await begin(server, who, fileOf(bytes));
        const part = join(server.photosDir, partPath(uploadId));

        const original = join(
          server.photosDir,
          originalPath({ vaultId, uploadId, name: `${SECRET}.jpg` }),
        );

        await Disk.makeFolder(server.photosDir, "originals", vaultId);
        await Disk.writeBytes(part, bytes);
        await arrange(part, original);

        expect(await upload(server, who, bytes)).toMatchObject({ had: false });
        expect(hashOf(await Disk.readBytes(original))).toBe(hashOf(bytes));
        expect(await Disk.namesIn(server.photosDir, "incoming")).toEqual([]);
      };

      await finishFrom(async () => undefined);
      await finishFrom((part, original) => Disk.moveTo(part, original));

      // In a folder that was restored from a copy: the original cut short, or whole beside a part.
      await finishFrom((_part, original) => Disk.writeBytes(original, noise(1000)));
      await finishFrom(async (part, original) => {
        await Disk.moveTo(part, original);
        await Disk.writeBytes(part, noise(MIB));
      });
      expect(await shelf(who)).toHaveLength(4);
    });

    it("takes a chunk sent twice once", async () => {
      const who = await person();
      const bytes = noise(12 * MIB);
      const first = bytes.subarray(0, 8 * MIB);
      const { uploadId } = await begin(server, who, fileOf(bytes));

      const together = await Promise.all([
        chunk(server, who, uploadId, 0, first),
        chunk(server, who, uploadId, 0, first),
      ]);

      const statuses = together.map(({ status }) => status);

      expect(statuses).toContain(200);
      expect(statuses.every((status) => [200, 409, 423].includes(status))).toBe(true);
      expect(statuses.filter((status) => status === 200)).toHaveLength(1);
      expect(await chunk(server, who, uploadId, 0, first)).toMatchObject({
        status: 409,
        body: { code: "conflict", offset: 8 * MIB },
      });
      expect(await chunk(server, who, uploadId, 8 * MIB, first)).toMatchObject({ status: 400 });
      expect(await chunk(server, who, uploadId, 8 * MIB, bytes.subarray(8 * MIB))).toMatchObject({
        status: 200,
        body: { kind: "done", had: false },
      });
    });

    it("makes one photo of a file that three clients send at once", async () => {
      const who = await person();
      const bytes = noise(20 * MIB);

      const ends = await Promise.all([1, 2, 3].map(() => upload(server, who, bytes)));

      expect(new Set(ends.map(({ photoId }) => photoId)).size).toBe(1);
      expect(await shelf(who)).toHaveLength(1);
      expect(await originalsOf(server, await vaultOf(who))).toHaveLength(1);
      expect(await Disk.namesIn(server.photosDir, "incoming")).toEqual([]);
    });

    it("makes one photo of a file sent twice at once without its hash", async () => {
      const who = await person();
      const bytes = noise(3 * MIB);
      const { sha256: _, ...unnamed } = fileOf(bytes);
      const [one, other] = await Promise.all([1, 2].map(() => begin(server, who, unnamed)));

      expect(one?.uploadId).not.toBe(other?.uploadId);

      const ends = await Promise.all(
        [one, other].map((each) => chunk(server, who, each?.uploadId ?? "", 0, bytes)),
      );

      expect(ends.map(({ status }) => status)).toEqual([200, 200]);
      expect(await shelf(who)).toHaveLength(1);
      expect(await Disk.namesIn(server.photosDir, "incoming")).toEqual([]);

      // The server learns that the vault has the second only from the core, and has placed it by then.
      const vaultId = await vaultOf(who);

      await settle([]);
      await eventually("the second to be deleted", async () =>
        (await originalsOf(server, vaultId)).length === 1 ? Option.some(true) : Option.none(),
      );
    });

    it("refuses bytes that are not the file, and takes the file after them", async () => {
      const who = await person();
      const bytes = noise(MIB);
      const { uploadId } = await begin(server, who, fileOf(bytes));

      expect(await chunk(server, who, uploadId, 0, noise(MIB))).toMatchObject({ status: 422 });
      expect(await shelf(who)).toEqual([]);
      expect(await progressOf(server, who, uploadId)).toEqual({ kind: "more", offset: 0 });
      expect(await chunk(server, who, uploadId, 0, bytes)).toMatchObject({
        status: 200,
        body: { kind: "done" },
      });
    });

    it("forgets an upload that expired, and finishes one whose bytes were all there", async () => {
      const who = await person();
      const [some, all] = [noise(2 * MIB), noise(MIB)];
      const lost = await begin(server, who, fileOf(some));
      const whole = await begin(server, who, fileOf(all));

      await chunk(server, who, lost.uploadId, 0, some.subarray(0, MIB));
      await Disk.writeBytes(join(server.photosDir, partPath(whole.uploadId)), all);
      await settle([lost.uploadId, whole.uploadId]);

      // A chunk would renew the upload, so the sweep is watched by the photo it makes of the other.
      await eventually("the sweep to finish the other", async () =>
        (await shelf(who)).length === 1 ? Option.some(true) : Option.none(),
      );
      expect(await progressOf(server, who, whole.uploadId)).toMatchObject({ kind: "done" });
      expect(await chunk(server, who, lost.uploadId, MIB, some.subarray(MIB))).toMatchObject({
        status: 404,
      });

      await settle([]);
      await eventually("its bytes to be deleted", async () =>
        (await Disk.namesIn(server.photosDir, "incoming")).length === 0
          ? Option.some(true)
          : Option.none(),
      );
    });

    it.each(["still", "clip"] as const)(
      "makes one photo of a Live Photo's two files, the %s sent first",
      async (first) => {
        const [who, other] = await Promise.all([person(), person()]);
        const liveId = crypto.randomUUID();

        const paths = {
          still: join(workDir, `${liveId}.heic`),
          clip: join(workDir, `${liveId}.mov`),
        };

        await livePair(paths.still, paths.clip, liveId);

        const files = {
          still: new Uint8Array(await Disk.readBytes(paths.still)),
          clip: new Uint8Array(await Disk.readBytes(paths.clip)),
        };

        // Named apart, as only the id says that they belong together.
        const names = { still: "IMG_0001.HEIC", clip: `${SECRET}.MOV` };
        const last = first === "still" ? "clip" : "still";

        await upload(server, who, files[first], names[first]);
        expect(
          await eventually("the first file to be read", async () =>
            Option.fromNullishOr((await shelf(who)).find(({ state }) => state === "ready")),
          ),
        ).toMatchObject({ kind: first === "still" ? "image" : "video", live: false });
        await upload(server, who, files[last], names[last]);

        const photo = await eventually(
          "the two to be one photo, with its clip's copy",
          async () => {
            const [found, ...others] = await shelf(who);

            if (found === undefined || others.length > 0 || !found.live) return Option.none();

            const read = await run(who.platform.photos.assets.get({ photoId: found.id }));

            return read.clip?.seals.play === null ? Option.none() : Option.some(read);
          },
        );

        const { clip } = photo;

        if (clip === null) throw new Error("The photo has no clip");

        expect(photo).toMatchObject({ kind: "image", name: names.still, live: true });

        const tickets = await Promise.all(
          [who, other].map(
            async ({ platform }) => (await run(platform.photos.images.pass())).ticket,
          ),
        );

        /** The bytes of a file as its owner gets them; nobody else gets any. */
        const got = async (of: typeof photo | typeof clip, rendition: "original" | "play") => {
          const { id: photoId, version, seals } = of;
          const seal = seals[rendition] ?? "none";

          const [mine, theirs] = await Promise.all(
            tickets.map((ticket) =>
              fetch(
                `${server.baseUrl}${photoImagePath({ photoId, version, rendition, seal, ticket })}`,
              ),
            ),
          );

          expect([mine?.status, theirs?.status]).toEqual([200, 404]);

          return new Uint8Array((await mine?.arrayBuffer()) ?? NOTHING);
        };

        expect(hashOf(await got(photo, "original"))).toBe(hashOf(files.still));
        expect(hashOf(await got(clip, "original"))).toBe(hashOf(files.clip));
        expect((await got(clip, "play")).length).toBeGreaterThan(0);

        // Both files count, and both are deleted with the photo.
        const vaultId = await vaultOf(who);
        const used = async () => (await run(who.platform.photos.vault.get()))?.bytes;

        expect(await used()).toBe(files.still.length + files.clip.length);
        expect(await originalsOf(server, vaultId)).toHaveLength(2);

        await run(who.platform.photos.assets.trash({ photoIds: [photo.id] }));
        expect(await shelf(who)).toEqual([]);
        expect((await shelf(who, "trash")).map(({ id }) => id)).toEqual([photo.id]);
        // The file of the clip sent again brings the photo back whole.
        expect(await upload(server, who, files.clip, names.clip)).toMatchObject({
          photoId: photo.id,
          had: true,
          restored: true,
        });
        expect((await shelf(who)).map(({ id, live }) => ({ id, live }))).toEqual([
          { id: photo.id, live: true },
        ]);

        await run(who.platform.photos.assets.trash({ photoIds: [photo.id] }));
        expect(await run(who.platform.photos.trash.empty({ confirm: true }))).toEqual({
          photos: 1,
        });
        await eventually("both files to be deleted", async () => {
          await settle([]);

          const [originals, pictures] = await Promise.all([
            originalsOf(server, vaultId),
            filesUnder(server, "derived"),
          ]);

          return originals.length === 0 &&
            !pictures.some((path) => path.includes(photo.id) || path.includes(clip.id))
            ? Option.some(true)
            : Option.none();
        });
        expect(await used()).toBe(0);
      },
    );

    it("brings a photo back from the trash", async () => {
      const who = await person();
      const bytes = await newPicture();
      const { photoId } = await upload(server, who, bytes);

      await run(
        who.platform.photos.assets.trash({ photoIds: (await shelf(who)).map(({ id }) => id) }),
      );
      expect(await shelf(who)).toEqual([]);
      expect(await upload(server, who, bytes)).toEqual({ photoId, had: true, restored: true });
      expect((await shelf(who)).map(({ id }) => id)).toEqual([photoId]);
    });

    it("deletes every byte of what is emptied out of the trash, and none of a neighbour's", async () => {
      const [who, other] = await Promise.all([person(), person()]);

      /** Uploads a picture, and answers the photo once its files are all there. */
      const ready = async (owner: Person) => {
        const made: { readonly photoId: string } = await upload(server, owner, await newPicture());

        return eventually("the photo to be read", async () =>
          Option.map(
            Option.fromNullishOr(
              (await shelf(owner)).find(
                ({ id, state }) => id === made.photoId && state === "ready",
              ),
            ),
            ({ id }) => id,
          ),
        );
      };

      const kept = await ready(who);
      const keptOriginals = await originalsOf(server, await vaultOf(who));
      const gone = await ready(who);
      const theirs = await ready(other);

      /** The files of these photos' pictures. */
      const filesOf = async (...photoIds: ReadonlyArray<string>) =>
        (await filesUnder(server, "derived")).filter((path) =>
          photoIds.some((id) => path.includes(id)),
        );

      const spared = await filesOf(kept, theirs);
      const theirOriginals = await originalsOf(server, await vaultOf(other));

      expect(spared.length).toBeGreaterThan(1);
      expect(theirOriginals).toHaveLength(1);
      expect(await filesOf(gone)).not.toEqual([]);
      expect(await originalsOf(server, await vaultOf(who))).toHaveLength(2);

      await run(who.platform.photos.assets.trash({ photoIds: [gone] }));
      await run(other.platform.photos.assets.trash({ photoIds: [theirs] }));
      expect(await run(who.platform.photos.trash.empty({ confirm: true }))).toEqual({ photos: 1 });
      await eventually("the photo's files to be deleted", async () => {
        await settle([]);

        const [pictures, originals] = await Promise.all([
          filesOf(gone),
          originalsOf(server, await vaultOf(who)),
        ]);

        return pictures.length === 0 && originals.length === 1 ? Option.some(true) : Option.none();
      });

      expect(await originalsOf(server, await vaultOf(who))).toEqual(keptOriginals);
      expect(await originalsOf(server, await vaultOf(other))).toEqual(theirOriginals);
      expect(await filesOf(kept, theirs)).toEqual(spared);
      expect((await shelf(who)).map(({ id }) => id)).toEqual([kept]);
      expect((await shelf(other, "trash")).map(({ id }) => id)).toEqual([theirs]);
    });

    it("reads a photo again that failed all its tries, and takes a lost original again", async () => {
      const who = await person();
      const broken = noise(1000);
      const { photoId } = await upload(server, who, broken);

      const failed = () =>
        eventually(
          "the photo to fail",
          async () => {
            await runHost("photos/probe:hurry", { photoId }, Schema.NullOr(Schema.Finite));

            return (await shelf(who))[0]?.state === "failed" ? Option.some(true) : Option.none();
          },
          120_000,
        );

      await failed();
      expect(await upload(server, who, broken)).toEqual({ photoId, had: true, restored: false });
      expect((await shelf(who))[0]?.state).toBe("processing");
      await failed();

      const vaultId = await vaultOf(who);
      const [lost = ""] = await originalsOf(server, vaultId);

      await Disk.remove(join(server.photosDir, "originals", vaultId, lost));
      expect(await upload(server, who, broken)).toEqual({ photoId, had: false, restored: false });
      expect(await originalsOf(server, vaultId)).toHaveLength(1);
      expect(await originalsOf(server, vaultId)).not.toContain(lost);
      expect(await shelf(who)).toHaveLength(1);
    });

    it("takes a file again whose original was cut short, and keeps the whole one", async () => {
      const who = await person();
      const bytes = noise(MIB);
      const { photoId } = await upload(server, who, bytes);
      const vaultId = await vaultOf(who);
      const [cut = ""] = await originalsOf(server, vaultId);

      await Disk.writeBytes(join(server.photosDir, "originals", vaultId, cut), bytes.subarray(1));
      expect(await upload(server, who, bytes)).toEqual({ photoId, had: false, restored: false });

      const mended = (await originalsOf(server, vaultId)).filter((name) => name !== cut);

      expect(mended).toHaveLength(1);
      await settle([]);
      await eventually("the cut one to be deleted", async () =>
        (await originalsOf(server, vaultId)).length === 1 ? Option.some(true) : Option.none(),
      );
      expect(await originalsOf(server, vaultId)).toEqual(mended);

      const kept = join(server.photosDir, "originals", vaultId, mended[0] ?? "");

      expect(hashOf(await Disk.readBytes(kept))).toBe(hashOf(bytes));
      expect(await upload(server, who, bytes)).toEqual({ photoId, had: true, restored: false });
    });

    it("keeps the bytes of a file whose photo is deleted while it is sent again", async () => {
      const who = await person();
      const bytes = noise(MIB);
      const { photoId } = await upload(server, who, bytes);
      const vaultId = await vaultOf(who);
      const [old = ""] = await originalsOf(server, vaultId);

      // Without its hash, as a client may send it; the end finds the photo by its bytes.
      const { sha256: _, ...unnamed } = fileOf(bytes);
      const { uploadId } = await begin(server, who, unnamed);
      const rest = await slowChunk(server, who, uploadId, bytes);

      await runHost(
        "photos/probe:replay",
        { place: vaultId, calls: [[{ kind: "delete", at: 0 }]] },
        Schema.Null,
      );

      const { status, body } = await rest.finish();

      expect({ status, body }).toMatchObject({ status: 200, body: { kind: "done", had: false } });
      expect(body).not.toMatchObject({ photoId });

      await settle([]);
      await eventually("the deleted photo's bytes to go", async () =>
        (await originalsOf(server, vaultId)).includes(old) ? Option.none() : Option.some(true),
      );

      const kept = originalPath({ vaultId, uploadId, name: `${SECRET}.jpg` });

      expect(hashOf(await Disk.readBytes(join(server.photosDir, kept)))).toBe(hashOf(bytes));
    });

    it("gives an upload up at once for its person, and for nobody else", async () => {
      const [who, other] = await Promise.all([person(), person()]);
      const bytes = noise(1000);
      const { uploadId } = await begin(server, who, fileOf(bytes));
      const part = join(server.photosDir, partPath(uploadId));
      const rest = await slowChunk(server, who, uploadId, bytes.subarray(0, 500));

      // While its person sends, a stranger hears nothing else than for an upload there is not.
      expect(await cancel(server, who, uploadId)).toMatchObject({ status: 423 });
      expect(await chunk(server, who, uploadId, 0, NOTHING)).toMatchObject({ status: 423 });

      const strange = await chunk(server, other, uploadId, 0, NOTHING);

      expect(strange).toEqual(await chunk(server, other, "nosuchupload", 0, NOTHING));
      expect(strange.status).toBe(404);
      expect(await cancel(server, other, uploadId)).toEqual(strange);

      expect(await rest.finish()).toEqual({ status: 200, body: { kind: "more", offset: 500 } });

      expect(await cancel(server, who, uploadId)).toEqual({
        status: 200,
        body: { kind: "cancelled" },
      });
      expect(await Disk.sizeAndTime(part).catch(() => null)).toBeNull();
      expect(await cancel(server, who, uploadId)).toMatchObject({ status: 404 });
      expect(await chunk(server, who, uploadId, 500, bytes.subarray(500))).toMatchObject({
        status: 404,
      });

      // One that is done is a photo, which nothing here deletes.
      const done = await upload(server, who, bytes);
      const vaultId = await vaultOf(who);
      const [name = ""] = await originalsOf(server, vaultId);
      const [doneId = ""] = name.split(".");

      expect(await cancel(server, who, doneId)).toEqual({
        status: 200,
        body: { kind: "done", ...done },
      });
      expect(await originalsOf(server, vaultId)).toEqual([name]);
    });

    it("lets nobody touch another person's upload, and nobody upload without the scope", async () => {
      const [who, other] = await Promise.all([person(), person()]);
      const bytes = noise(1000);
      const { uploadId } = await begin(server, who, fileOf(bytes));

      expect(await chunk(server, other, uploadId, 0, bytes)).toMatchObject({ status: 404 });
      expect(await chunk(server, admin, uploadId, 0, NOTHING)).toMatchObject({ status: 404 });
      expect(await chunk(server, who, "../../etc/passwd", 0, bytes)).toMatchObject({
        status: 404,
      });
      expect(await progressOf(server, who, uploadId)).toEqual({ kind: "more", offset: 0 });

      expect((await startOf(server, who, fileOf(bytes, `${SECRET}.txt`))).status).toBe(400);

      const climbing = { name: `../${SECRET}.jpg`, bytes: 1, modifiedAt: 0 };

      expect((await startOf(server, who, climbing)).status).toBe(400);

      const unsigned = await fetch(`${server.baseUrl}${PHOTO_UPLOADS_PATH}`, {
        method: "POST",
        body: JSON.stringify(fileOf(bytes)),
      });

      expect(unsigned.status).toBe(401);

      const { key } = await run(
        who.platform.core.auth.apiKeys.create({
          name: "reader",
          scopes: ["photos:read", "photos:play"],
        }),
      );

      const reader = { platform: await keyIn(scope, key) };

      expect((await startOf(server, reader, fileOf(bytes))).status).toBe(403);
      expect((await chunk(server, reader, uploadId, 0, bytes)).status).toBe(403);
      expect((await cancel(server, reader, uploadId)).status).toBe(403);

      // At the guest address even the person's own session finds nothing there.
      const token = await bearerOf(who);

      const atGuestAddress = (method: string, path: string) =>
        new Promise<number>((resolve, reject) => {
          const sending = request(`${server.baseUrl}${path}`, {
            method,
            headers: {
              host: "guest.example.test",
              authorization: `Bearer ${token}`,
              "upload-offset": "0",
              "content-length": "0",
            },
          });

          sending.on("error", reject);
          sending.on("response", (response) => {
            response.resume();
            resolve(response.statusCode ?? 0);
          });
          sending.end();
        });

      expect(
        await Promise.all([
          atGuestAddress("POST", PHOTO_UPLOADS_PATH),
          atGuestAddress("PATCH", photoUploadPath(uploadId)),
          atGuestAddress("HEAD", photoUploadPath(uploadId)),
          atGuestAddress("DELETE", photoUploadPath(uploadId)),
        ]),
      ).toEqual([404, 404, 404, 404]);
      expect(await progressOf(server, who, uploadId)).toEqual({ kind: "more", offset: 0 });
    });

    it("deletes every byte of an account that is deleted", async () => {
      const who = await person();
      const vaultId = await vaultOf(who);
      const picture = await newPicture();
      const { photoId } = await upload(server, who, picture);
      const { uploadId } = await begin(server, who, fileOf(noise(MIB)));
      const last = noise(MIB);
      const late = await begin(server, who, fileOf(last));

      await chunk(server, who, uploadId, 0, noise(1000));
      await eventually("the photo to be read", async () =>
        (await shelf(who))[0]?.state === "ready" ? Option.some(true) : Option.none(),
      );

      const rest = await slowChunk(server, who, late.uploadId, last);

      const mine = async () =>
        (await filesUnder(server)).filter((path) =>
          [vaultId, photoId, uploadId, late.uploadId].some((id) => path.includes(id)),
        );

      expect(await mine()).toHaveLength(5);

      const { userId } = await run(who.platform.core.auth.sessions.current());

      const { deletionId } = await run(
        admin.platform.core.accounts.users.remove({ userId, confirmUsername: who.username }),
      );

      await eventually("the account's cleanup", async () => {
        const found = await run(admin.platform.core.accounts.users.deletionStatus({ deletionId }));

        return found.completedAt !== null ? Option.some(true) : Option.none();
      });

      // The request ended with the account's sessions, and what came of it goes with the rest.
      expect((await rest.finish()).status).toBe(401);
      await settle([]);
      await eventually("its bytes to be deleted", async () =>
        (await mine()).length === 0 ? Option.some(true) : Option.none(),
      );
    });

    it("refuses a file past the person's limit before any of it is sent, until there is room", async () => {
      const who = await person();
      const { userId } = await run(who.platform.core.auth.sessions.current());
      const [first, second] = [noise(2 * MIB), noise(2 * MIB)];
      const { photoStorage } = admin.platform.core.accounts;

      await run(photoStorage.setLimit({ userId, bytes: 3 * MIB }));

      const { photoId } = await upload(server, who, first);

      const refused = async () => {
        const answer = await startOf(server, who, fileOf(second));

        return Schema.decodeUnknownSync(
          Schema.Struct({
            status: Schema.Finite,
            body: Schema.Struct({ code: Schema.String, message: Schema.String }),
          }),
        )(answer);
      };

      expect(await refused()).toEqual({
        status: 409,
        body: {
          code: "conflict",
          message: "This doesn't fit in the 3 MB your photos may take.",
        },
      });
      // The SDK hears it once, and does not ask again as it does a server that is busy.
      expect(await Effect.runPromiseExit(uploading(server, who, second))).toMatchObject({
        cause: { reasons: [{ error: { _tag: "Conflict" } }] },
      });
      expect(await upload(server, who, first)).toEqual({ photoId, had: true, restored: false });

      await run(
        who.platform.photos.assets.trash({ photoIds: (await shelf(who)).map(({ id }) => id) }),
      );
      expect((await refused()).body.message).toBe(
        "This doesn't fit in the 3 MB your photos may take. Empty your trash to make room.",
      );

      await run(who.platform.photos.trash.empty({ confirm: true }));
      await eventually("the trash to be empty", async () =>
        (await shelf(who, "trash")).length === 0 ? Option.some(true) : Option.none(),
      );

      expect(await upload(server, who, second)).toMatchObject({ had: false });
      expect(await run(photoStorage.get({ userId }))).toEqual({
        usedBytes: 2 * MIB,
        limitBytes: 3 * MIB,
      });
    });

    it.skipIf(!mountable)(
      "takes no more than the disk has beyond what it leaves free",
      async () => {
        const small = await newServer("small", { kibibytes: FREE_MIN_KIB + 24 * 1024 });
        const who = await person();
        const [first, second] = [noise(16 * MIB), noise(16 * MIB)];
        const inside = join(`/proc/${String(small.pid())}/root`, small.photosDir);

        const { uploadId } = await begin(small, who, fileOf(first));

        // Eight MiB of the first are to come, so the second does not fit though the disk has room.
        expect((await chunk(small, who, uploadId, 0, first.subarray(0, 8 * MIB))).status).toBe(200);
        expect((await startOf(small, who, fileOf(second))).status).toBe(507);

        await Disk.writeBytes(join(inside, "other"), noise(12 * MIB));
        expect(await chunk(small, who, uploadId, 8 * MIB, first.subarray(8 * MIB))).toMatchObject({
          status: 507,
          body: { code: "rate_limited" },
        });
        expect(await progressOf(small, who, uploadId)).toEqual({
          kind: "more",
          offset: 8 * MIB,
        });

        await Disk.remove(join(inside, "other"));
        expect(await upload(small, who, first)).toMatchObject({ had: false });

        // What an upload held is free at once, and what is left of none is nobody's rest.
        const third = noise(4 * MIB);
        const held = await begin(small, who, fileOf(third));

        expect((await startOf(small, who, fileOf(noise(5 * MIB)))).status).toBe(507);
        expect((await cancel(small, who, held.uploadId)).status).toBe(200);

        const next = await begin(small, who, fileOf(noise(5 * MIB)));

        expect((await cancel(small, who, next.uploadId)).status).toBe(200);
        await Disk.writeBytes(join(inside, partPath("leftover1")), noise(4 * MIB));
        expect((await startOf(small, who, fileOf(noise(5 * MIB)))).status).toBe(507);
        await small.kill();
      },
    );

    it.skipIf(!mountable)(
      "leaves its room free when the disk fills up while two large files are on their way",
      async () => {
        const small = await newServer("filling", { kibibytes: FREE_MIN_KIB + 80 * 1024 });
        const who = await person();
        const files = [noise(32 * MIB), noise(32 * MIB)];
        const inside = join(`/proc/${String(small.pid())}/root`, small.photosDir);

        const sendings = await Promise.all(
          files.map(async (bytes) => {
            const { uploadId } = await begin(small, who, fileOf(bytes));
            const sending = await beginRest(small, who, uploadId, bytes.length);

            sending.to.write(bytes.subarray(0, 4 * MIB));
            await pastSize(join(inside, partPath(uploadId)), 4 * MIB - 1);

            return { uploadId, bytes, sending };
          }),
        );

        // Both were let in to their ends, with 56 MiB to come. Then the disk has room for 32.
        await Disk.writeBytes(join(inside, "other"), noise(40 * MIB));

        for (const { bytes, sending } of sendings) sending.to.end(bytes.subarray(4 * MIB));

        const answers = await Promise.all(sendings.map(({ sending }) => sending.answer));

        expect(answers.some((answer) => answer?.status === 507)).toBe(true);
        expect(await Disk.freeIn(inside)).toBeGreaterThanOrEqual(FREE_MIN_KIB * 1024);

        await Disk.remove(join(inside, "other"));
        // What came is kept, and both files go on from there.
        await Promise.all(
          sendings.map(async ({ uploadId, bytes }) => {
            const has = await offsetOf(small, who, uploadId);

            expect(has).toBeGreaterThanOrEqual(4 * MIB);

            const rest = await beginRest(small, who, uploadId, bytes.length - has, has);

            rest.to.end(bytes.subarray(has));
            expect(await rest.answer).toMatchObject({ status: 200, body: { kind: "done" } });
          }),
        );
        await small.kill();
      },
    );

    it.skipIf(!mountable)(
      "makes no photo while uploads wait on another disk or mount than the originals",
      async () => {
        const apart = await newServer("apart", { kibibytes: 64 * 1024, at: "originals" });
        const bound = await newServer("bound", { at: "originals" });
        const [who, bytes] = [await person(), noise(MIB)];

        const refusal = {
          status: 507,
          body: {
            code: "internal",
            message:
              "The server's incoming and originals folders are on different disks or mounts; the photos folder must be one",
          },
        };

        expect(await startOf(apart, who, fileOf(bytes))).toEqual(refusal);

        // Two mounts of one disk look like one until the file is whole.
        const { uploadId } = await begin(bound, who, fileOf(bytes));

        expect(await chunk(bound, who, uploadId, 0, bytes)).toEqual(refusal);
        expect(await chunk(bound, who, uploadId, 0, NOTHING)).toEqual(refusal);
        await Promise.all([apart.kill(), bound.kill()]);
      },
    );

    it("repairs and deletes nothing while the photos disk is not mounted", async () => {
      const who = await person();
      const [old, fresh] = [noise(MIB), noise(MIB)];
      const done = await upload(server, who, old);
      const vaultId = await vaultOf(who);
      const before = await originalsOf(server, vaultId);
      const disk = `${server.photosDir} disk`;

      await runHost("photos/probe:wait", { waits: true }, Schema.Null);

      try {
        await server.kill();
        await Disk.moveTo(server.photosDir, disk);
        await Disk.makeFolder(server.photosDir);
        await server.start();

        const refusals = await Promise.all(
          [old, fresh].map((bytes) => startOf(server, who, fileOf(bytes))),
        );

        expect(refusals).toEqual(
          refusals.map(() => ({
            status: 507,
            body: {
              code: "internal",
              message:
                "The server's photos folder is not the one it keeps photos in. Is its disk mounted?",
            },
          })),
        );

        await runHost(
          "photos/probe:discardFiles",
          { paths: ["originals/novault/noupload.jpg"] },
          Schema.Null,
        );
        await settle([]);
        await eventually("the sweep to refuse the folder", async () =>
          server.logs().includes("PhotoMount.unusable") ? Option.some(true) : Option.none(),
        );
        expect(await Disk.namesIn(server.photosDir)).toEqual([]);

        await server.kill();
        await Disk.remove(server.photosDir);
        await Disk.moveTo(disk, server.photosDir);
        await server.start();
      } finally {
        await runHost("photos/probe:wait", { waits: false }, Schema.Null);
      }

      expect(await originalsOf(server, vaultId)).toEqual(before);
      expect(await upload(server, who, old)).toEqual({ ...done, had: true });
      expect(await upload(server, who, fresh)).toMatchObject({ had: false });

      await settle([]);
      await upload(server, who, noise(1000));
      expect(await originalsOf(server, vaultId)).toEqual(expect.arrayContaining([...before]));
    });

    it("names no file, photo, upload, or vault in what an admin reads", async () => {
      const jobs = await run(
        admin.platform.core.jobs.list({ paginationOpts: { numItems: 200, cursor: null } }),
      );

      const read = [JSON.stringify(jobs.page), ...servers.map((each) => each.logs())].join("\n");

      expect(read).toContain("photos.ingest");
      expect(read).not.toContain(SECRET);
      expect(read).not.toContain("originals/");
      expect(read).toContain(`${PHOTO_UPLOADS_PATH}/…`);
      expect(read).not.toMatch(/photos\/uploads\/\w/u);
    });
  },
);
