import { createServer } from "node:http";
import type { IncomingMessage } from "node:http";
import { text } from "node:stream/consumers";
import { setTimeout } from "node:timers/promises";

import { Predicate, Schema } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";

import { FileRefused } from "./file-refused";
import { senderFor } from "./sender";
import type { Listener } from "./sender";

const CHUNK = 4;

const SHA256 = "a".repeat(64);

const DONE = { kind: "done", photoId: "photo1", had: false, restored: false };

const STARTED = { kind: "send", uploadId: "u1", offset: 0, chunkBytes: CHUNK };

const tokenOf = (subject: string, nth = 1): string =>
  ["e30", Buffer.from(JSON.stringify({ sub: subject })).toString("base64url"), `${nth}`].join(".");

const nothing = (): void => undefined;

const never = new AbortController().signal;

/** A request the server was sent, and the way to answer it. */
interface Call {
  readonly method: string;
  readonly path: string;
  readonly offset: number;
  readonly body: string;
  readonly token: string | undefined;
  readonly answer: (status: number, body: Schema.Json, headers?: Record<string, string>) => void;
}

const servers: Array<ReturnType<typeof createServer>> = [];

afterEach(() => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

/** A server that has `onCall` answer, and what it was sent. */
const serve = async (onCall: (call: Call) => void) => {
  const calls: Array<string> = [];

  const hear = async (request: IncomingMessage, answer: Call["answer"]): Promise<void> => {
    const { method = "", url: path = "", headers } = request;

    const call = {
      method,
      path,
      offset: Number(headers["upload-offset"] ?? 0),
      body: await text(request),
      token: headers.authorization?.replace("Bearer ", ""),
      answer,
    };

    calls.push(`${method} ${path}`);
    onCall(call);
  };

  const server = createServer((request, response) => {
    void hear(request, (status, body, headers = {}) => {
      response.writeHead(status, { "content-type": "application/json", ...headers });
      response.end(JSON.stringify(body));
    });
  });

  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  const { port } = Schema.decodeUnknownSync(Schema.Struct({ port: Schema.Int }))(server.address());

  /** The browser's session, whose token is `next` once it is renewed. */
  const session = { token: tokenOf("ada|1"), next: tokenOf("ada|1", 2), renewals: 0 };

  const network = new EventTarget();
  const accessToken = () => Promise.resolve(session.token);

  const sendTo = senderFor({
    url: `http://127.0.0.1:${String(port)}`,
    session: {
      accessToken,
      refreshOnRefusal: async (call) => {
        try {
          return await call(session.token);
        } catch (cause) {
          session.renewals += 1;
          session.token = session.next;
          throw cause;
        }
      },
    },
    subject: "ada|1",
    network,
  });

  const send = (file: File, hears: Partial<Listener> = {}) =>
    sendTo(file, SHA256, { signal: never, onSent: nothing, onAway: nothing, ...hears });

  return { calls, send, session, network };
};

const beach = (body = "0123456789"): File => new File([body], "beach.jpg", { lastModified: 5 });

describe("sending a file", () => {
  it("sends all of it as the person, and says how much the server has", async () => {
    const bodies: Array<string> = [];

    const { send } = await serve(({ method, body, offset, answer }) => {
      bodies.push(body);

      if (method === "POST") answer(200, STARTED);
      else answer(200, offset === 8 ? DONE : { kind: "more", offset: offset + CHUNK });
    });

    const sent: Array<number> = [];

    await expect(
      send(beach(), { onSent: (bytes) => void sent.push(bytes) }),
    ).resolves.toMatchObject({ had: false });
    expect(JSON.parse(bodies[0] ?? "")).toEqual({
      name: "beach.jpg",
      bytes: 10,
      sha256: SHA256,
      modifiedAt: 5,
    });
    expect(bodies.slice(1)).toEqual(["0123", "4567", "89"]);
    expect(sent).toEqual([0, 4, 8, 10]);
  });

  it("gives up at the server what it was sending when it is stopped", async () => {
    const stop = new AbortController();

    const { calls, send } = await serve(({ method, answer }) => {
      if (method === "POST") answer(200, STARTED);
      else if (method === "DELETE") answer(200, { kind: "cancelled" });
      else stop.abort();
    });

    await expect(send(beach(), { signal: stop.signal })).rejects.toThrow();
    expect(calls).toEqual([
      "POST /api/photos/uploads",
      "PATCH /api/photos/uploads/u1",
      "DELETE /api/photos/uploads/u1",
    ]);
  });

  it("waits for the upload's name when it is stopped before that, to give it up", async () => {
    const stop = new AbortController();
    let start: Call | undefined;

    const { calls, send } = await serve((call) => {
      if (call.method === "POST") start = call;
      else call.answer(200, { kind: "cancelled" });
    });

    const sending = send(beach(), { signal: stop.signal });
    const stopped = expect(sending).rejects.toThrow();

    await vi.waitFor(() => expect(start).toBeDefined());
    stop.abort();
    start?.answer(200, STARTED);
    await stopped;
    expect(calls).toEqual(["POST /api/photos/uploads", "DELETE /api/photos/uploads/u1"]);
  });

  it.each([500, 503])(
    "asks no more once it is stopped between two tries, after %i",
    async (status) => {
      const stop = new AbortController();

      // The next try would be a minute later, or at once with the network.
      const { calls, send, network } = await serve(({ answer }) =>
        answer(status, null, { "retry-after": "60" }),
      );

      const stopped = expect(send(beach(), { signal: stop.signal })).rejects.toThrow();

      await vi.waitFor(() => expect(calls).toHaveLength(1));
      // Lets the answer arrive, so that the stop comes in the wait after it.
      await setTimeout(100);
      stop.abort();
      await stopped;
      network.dispatchEvent(new Event("online"));
      await setTimeout(100);
      expect(calls).toEqual(["POST /api/photos/uploads"]);
    },
  );

  it("gives up a file that changed while it was sent", async () => {
    class Changing extends File {
      override slice(start = 0, end = 0): Blob {
        return start === 0 ? super.slice(start, end) : new Blob([]);
      }
    }

    const { calls, send } = await serve(({ method, answer }) => {
      if (method === "POST") answer(200, STARTED);
      else answer(200, method === "DELETE" ? { kind: "cancelled" } : { kind: "more", offset: 4 });
    });

    const changing = new Changing(["0123456789"], "beach.jpg");

    await expect(send(changing)).rejects.toBeInstanceOf(FileRefused);
    expect(calls.at(-1)).toBe("DELETE /api/photos/uploads/u1");
  });

  it("sends nothing as someone else who signed in meanwhile", async () => {
    const as: Array<string | undefined> = [];

    const { send, session } = await serve(({ method, token, answer }) => {
      as.push(token);

      if (method === "POST") {
        session.token = tokenOf("bo|2");
        answer(200, STARTED);
      } else answer(401, { code: "unauthenticated", message: "Sign in" });
    });

    await expect(send(beach())).rejects.toSatisfy((cause) =>
      Predicate.isTagged(cause, "Unauthenticated"),
    );
    expect(as).toEqual([tokenOf("ada|1"), undefined]);
    expect(session.renewals).toBe(0);
  });

  it("goes on where it was with a renewed token when the server refuses the one it has", async () => {
    const { calls, send, session } = await serve(({ method, token, offset, answer }) => {
      if (token === tokenOf("ada|1") && offset === CHUNK) {
        answer(401, { code: "unauthenticated", message: "Sign in" });
      } else if (method === "POST") {
        answer(200, { ...STARTED, offset: token === tokenOf("ada|1") ? 0 : CHUNK });
      } else answer(200, offset === 8 ? DONE : { kind: "more", offset: offset + CHUNK });
    });

    const sent: Array<number> = [];

    await expect(
      send(beach(), { onSent: (bytes) => void sent.push(bytes) }),
    ).resolves.toMatchObject({ had: false });
    expect(session.renewals).toBe(1);
    expect(sent).toEqual([0, 4, 4, 8, 10]);
    expect(calls.map((call) => call.split(" ")[0])).toEqual([
      "POST",
      "PATCH",
      "PATCH",
      "POST",
      "PATCH",
      "PATCH",
    ]);
  });

  it("renews the token as often as the server refuses it after more bytes", async () => {
    let had = 0;
    let taken = tokenOf("ada|1");

    // A long file: each token lasts for one chunk of it.
    const { send, session } = await serve(({ method, token, offset, answer }) => {
      if (token !== taken) answer(401, { code: "unauthenticated", message: "Sign in" });
      else if (method === "POST") answer(200, { ...STARTED, offset: had });
      else {
        had = offset + CHUNK;
        taken = tokenOf("ada|1", 1 + had / CHUNK);
        session.next = taken;
        answer(200, offset === 8 ? DONE : { kind: "more", offset: had });
      }
    });

    await expect(send(beach())).resolves.toMatchObject({ had: false });
    expect(session.renewals).toBe(2);
  });

  it("does not ask for ever when the server refuses a person who is signed in", async () => {
    const { calls, send, session } = await serve(({ answer }) =>
      answer(401, { code: "unauthenticated", message: "Sign in" }),
    );

    await expect(send(beach())).rejects.toSatisfy((cause) =>
      Predicate.isTagged(cause, "Unauthenticated"),
    );
    expect(calls).toHaveLength(2);
    expect(session.renewals).toBe(1);
  });

  it("says that the server is away, and goes on once the browser is on a network again", async () => {
    let answers = 0;

    const { calls, send, network } = await serve(({ method, answer }) => {
      answers += 1;

      // A server that is away for as long as it says, but for the network.
      if (answers === 2) answer(503, null, { "retry-after": "3600" });
      else answer(200, method === "POST" ? { ...STARTED, offset: 8 } : DONE);
    });

    const isAway = Promise.withResolvers<void>();
    const sending = send(beach(), { onAway: isAway.resolve });

    await isAway.promise;
    await vi.waitFor(() => {
      network.dispatchEvent(new Event("online"));
      expect(calls).toHaveLength(3);
    });
    await expect(sending).resolves.toMatchObject({ had: false });
  });

  it("sends a photo that is older than 1970 with the earliest date there is", async () => {
    let said = "";

    const { send } = await serve(({ body, answer }) => {
      said = body;
      answer(200, { kind: "have", photoId: "photo1", restored: false });
    });

    await send(new File(["x"], "old.jpg", { lastModified: -5 }));
    expect(JSON.parse(said)).toMatchObject({ modifiedAt: 0 });
  });

  it("refuses a file the server would not take, and asks it nothing", async () => {
    const { calls, send } = await serve(nothing);

    await expect(send(beach(""))).rejects.toThrow("This file is empty.");
    await expect(send(new File(["x"], `${"a".repeat(300)}.jpg`))).rejects.toThrow(
      "Lar takes no file with this name.",
    );
    expect(calls).toEqual([]);
  });
});
