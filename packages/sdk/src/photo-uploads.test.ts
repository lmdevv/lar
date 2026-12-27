import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:http";

import { PhotoFile } from "@lar-media/contracts/photo-uploads";
import { Clock, Duration, Effect, Fiber, Predicate, Redacted } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";

import * as PhotoUploads from "./photo-uploads";

const CHUNK = 4;

const BYTES = new TextEncoder().encode("0123456789");

const file = PhotoFile.make({
  name: "beach.jpg",
  bytes: PhotoFile.fields.bytes.make(BYTES.length),
  sha256: "a".repeat(64),
  modifiedAt: PhotoFile.fields.modifiedAt.make(0),
});

const DONE = { kind: "done", photoId: "photo1", had: false, restored: false };

interface Call {
  readonly method: string;
  readonly path: string;
  readonly offset: string | undefined;
  readonly body: string;
}

/** How a server answers a request: with a status and a body, by dropping the connection, or never. */
type Answer =
  | "drop"
  | "wait"
  | readonly [status: number, body: unknown, headers?: Record<string, string>];

/** What a proxy in front of the server answers with: a page that ends, breaks off, or never ends. */
class Page {
  readonly html = "<html><h1>Refused</h1></html>";
  readonly end: "whole" | "cut" | "open";

  constructor(end: Page["end"]) {
    this.end = end;
  }
}

const page = (
  status: number,
  headers: Record<string, string> = {},
  end: Page["end"] = "whole",
): Answer => [status, new Page(end), headers];

const servers: Array<ReturnType<typeof createServer>> = [];

afterEach(() => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

/** The last request a server that never ends its trouble is asked, so that a test ends. */
const CALLS_MAX = 2000;

/** A clock that is at the end of each wait at once, and keeps how long the waits were. */
const makeClock = (sleep?: Clock.Clock["sleep"]) => {
  const waits: Array<number> = [];
  const passed = () => waits.reduce((sum, wait) => sum + wait, 0);
  const nanos = () => BigInt(passed()) * 1_000_000n;

  const clock: Clock.Clock = {
    currentTimeMillisUnsafe: passed,
    currentTimeMillis: Effect.sync(passed),
    currentTimeNanosUnsafe: nanos,
    currentTimeNanos: Effect.sync(nanos),
    monotonicTimeNanosUnsafe: nanos,
    monotonicTimeNanos: Effect.sync(nanos),
    sleep: sleep ?? ((duration) => Effect.sync(() => void waits.push(Duration.toMillis(duration)))),
  };

  return { clock, waits, passed };
};

type Answers = ReadonlyArray<Answer> | ((call: Call, index: number) => Answer);

/** A server that gives `answers` in turn, or answers each call as it says, and what it was sent. */
const serve = async (answers: Answers) => {
  const calls: Array<Call> = [];
  let closed = 0;

  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const parts: Array<Buffer> = [];

    request.on("data", (part: Buffer) => parts.push(part));
    request.on("end", () => {
      const offset = request.headers["upload-offset"];

      const call = {
        method: request.method ?? "",
        path: request.url ?? "",
        offset: Predicate.isString(offset) ? offset : undefined,
        body: Buffer.concat(parts).toString("utf8"),
      };

      const index = calls.push(call) - 1;

      const answer =
        index >= CALLS_MAX
          ? refused(403, "forbidden")
          : Predicate.isFunction(answers)
            ? answers(call, index)
            : (answers[index] ?? refused(403, "forbidden"));

      if (answer === "drop") {
        request.socket.destroy();

        return;
      }

      if (answer === "wait") {
        response.on("close", () => {
          closed += 1;
        });

        return;
      }

      const [status, body, headers = {}] = answer;

      response.writeHead(status, { "content-type": "application/json", ...headers });

      if (!(body instanceof Page)) response.end(JSON.stringify(body));
      else if (body.end === "whole") response.end(body.html);
      else {
        response.write(body.html, () => {
          if (body.end === "cut") request.socket.destroy();
        });
      }
    });
  });

  servers.push(server);
  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));

  const address = server.address();

  if (address === null || Predicate.isString(address)) throw new Error("Not listening on TCP");

  const options = {
    url: `http://127.0.0.1:${String(address.port)}/`,
    bearer: Effect.succeedSome(Redacted.make("token")),
  };

  return { options, calls, closed: () => closed };
};

/** Uploads `named` to a server that answers as `serve` says, and answers what it was sent. */
const uploadTo = async (
  answers: Answers,
  named: PhotoFile = file,
  whileAway?: Effect.Effect<void>,
) => {
  const { options, calls } = await serve(answers);
  const { clock, waits, passed } = makeClock();
  const sent: Array<number> = [];
  const told = new Set<string>();

  const outcome = await Effect.runPromise(
    PhotoUploads.upload(
      options,
      named,
      (start, end) => Effect.succeed(BYTES.slice(start, end)),
      (bytes, uploadId) =>
        Effect.sync(() => {
          sent.push(bytes);
          told.add(uploadId);
        }),
      whileAway,
    ).pipe(Effect.provideService(Clock.Clock, clock), Effect.result),
  );

  return {
    outcome,
    sent,
    told: [...told],
    chunks: calls.slice(1).map(({ offset, body }) => [offset, body]),
    calls,
    waits,
    passed: passed(),
  };
};

const send = (offset: number, uploadId = "u1"): Answer => [
  200,
  { kind: "send", uploadId, offset, chunkBytes: CHUNK },
];

const more = (offset: number): Answer => [200, { kind: "more", offset }];

const refused = (status: number, code: string, extra = {}): Answer => [
  status,
  { code, message: "Refused", ...extra },
];

const refusedFor = (seconds: string): Answer => [
  429,
  { code: "rate_limited", message: "Refused" },
  { "retry-after": seconds },
];

const PHOTO = { photoId: "photo1", had: false, restored: false };

describe("PhotoUploads.upload", () => {
  it("sends a file in chunks from where the server has it, and says how far it is", async () => {
    const restored = { ...DONE, restored: true };
    const { outcome, sent, calls, chunks } = await uploadTo([send(4), more(8), [200, restored]]);

    expect(outcome).toMatchObject({ _tag: "Success", success: { ...PHOTO, restored: true } });
    expect(calls[0]).toMatchObject({ method: "POST" });
    expect(JSON.parse(calls[0]?.body ?? "")).toEqual({
      name: "beach.jpg",
      bytes: 10,
      sha256: "a".repeat(64),
      modifiedAt: 0,
    });
    expect(chunks).toEqual([
      ["4", "4567"],
      ["8", "89"],
    ]);
    expect(sent).toEqual([4, 8, 10]);
  });

  it("sends nothing of a file the vault has", async () => {
    const { outcome, chunks } = await uploadTo([
      [200, { kind: "have", photoId: "photo1", restored: true }],
    ]);

    expect(outcome).toMatchObject({ success: { photoId: "photo1", had: true, restored: true } });
    expect(chunks).toEqual([]);
  });

  it("asks how far the upload is after a dropped connection, and goes on from there", async () => {
    const { outcome, chunks } = await uploadTo([send(0), "drop", more(4), more(8), [200, DONE]]);

    expect(outcome).toMatchObject({ success: PHOTO });
    expect(chunks).toEqual([
      ["0", "0123"],
      ["0", ""],
      ["4", "4567"],
      ["8", "89"],
    ]);
  });

  it("finishes with an empty chunk when the last answer was lost, or the server was busy", async () => {
    const { outcome, chunks } = await uploadTo([
      send(8),
      "drop",
      [423, { code: "conflict", message: "Busy" }, { "retry-after": "0" }],
      [200, DONE],
    ]);

    expect(outcome).toMatchObject({ success: PHOTO });
    expect(chunks).toEqual([
      ["8", "89"],
      ["0", ""],
      ["0", ""],
    ]);
  });

  it("goes on from the offset a server names that has another", async () => {
    const { outcome, chunks } = await uploadTo([
      send(0),
      refused(409, "conflict", { offset: 8 }),
      [200, DONE],
    ]);

    expect(outcome).toMatchObject({ success: PHOTO });
    expect(chunks).toEqual([
      ["0", "0123"],
      ["8", "89"],
    ]);
  });

  it("starts again once when its upload is gone or its bytes were not the file", async () => {
    const again = await uploadTo([send(8), refused(404, "not_found"), send(8, "u2"), [200, DONE]]);

    const twice = await uploadTo([
      send(8),
      refused(422, "invalid_args"),
      send(8),
      refused(422, "invalid_args"),
    ]);

    expect(again.outcome).toMatchObject({ success: PHOTO });
    expect(again.calls.map(({ method }) => method)).toEqual(["POST", "PATCH", "POST", "PATCH"]);
    expect(again.told).toEqual(["u1", "u2"]);
    expect(twice.outcome).toMatchObject({ failure: { _tag: "InvalidArgs" } });
    expect(twice.calls).toHaveLength(4);
  });

  it("does not try again when the disk is full or the session may not upload", async () => {
    const full = await uploadTo([refused(507, "rate_limited")]);
    const forbidden = await uploadTo([send(0), refused(403, "forbidden")]);

    expect(full.outcome).toMatchObject({ failure: { _tag: "RateLimited" } });
    expect(forbidden.outcome).toMatchObject({ failure: { _tag: "Forbidden" } });
    expect([full.calls.length, forbidden.calls.length]).toEqual([1, 2]);
  });

  it("asks once when a proxy refuses for good, and says what a 413 is about", async () => {
    const statuses = [401, 403, 413, 507];
    const starts = await Promise.all(statuses.map((status) => uploadTo([page(status)])));
    const sends = await Promise.all(statuses.map((status) => uploadTo([send(0), page(status)])));
    const signIn = await uploadTo([page(200)]);

    expect(starts.map(({ calls }) => calls.length)).toEqual([1, 1, 1, 1]);
    expect(sends.map(({ calls }) => calls.length)).toEqual([2, 2, 2, 2]);
    expect(sends.map(({ outcome }) => outcome)).toMatchObject([
      { failure: { _tag: "Internal" } },
      { failure: { _tag: "Internal" } },
      {
        failure: {
          _tag: "Internal",
          message:
            "Something in front of the server, such as a reverse proxy, refuses pieces of this size; let it take request bodies of 1 MiB",
        },
      },
      { failure: { _tag: "Internal" } },
    ]);
    expect(signIn).toMatchObject({ outcome: { failure: { _tag: "ProtocolError" } }, waits: [] });
  });

  it("waits as long as a proxy asks whose server is away, and never not at all", async () => {
    const away = page(503, { "retry-after": "7" });
    const { outcome, waits } = await uploadTo([away, send(8), away, [200, DONE]]);
    const now = { "retry-after": "0" };

    const hurried = await uploadTo([
      page(429, now),
      page(408),
      send(8),
      page(408, now),
      page(423, now),
      [200, DONE],
    ]);

    expect([outcome, hurried.outcome]).toMatchObject([{ success: PHOTO }, { success: PHOTO }]);
    expect(waits).toEqual([7000, 7000]);
    expect(hurried.waits).toEqual([500, 1000, 500, 1000]);
  });

  it("keeps what a refusal's status says when its page breaks off or never ends", async () => {
    const asked = { "retry-after": "7" };

    const [cut, open, waited] = await Promise.all([
      uploadTo([send(0), page(413, {}, "cut")]),
      uploadTo([send(0), page(413, {}, "open")]),
      uploadTo([page(503, asked, "cut"), send(8), page(503, asked, "open"), [200, DONE]]),
    ]);

    for (const { outcome, calls } of [cut, open]) {
      expect(outcome).toMatchObject({ failure: { _tag: "Internal" } });
      expect(JSON.stringify(outcome)).toContain("request bodies of 1 MiB");
      expect(calls).toHaveLength(2);
    }

    expect(waited).toMatchObject({ outcome: { success: PHOTO }, waits: [7000, 7000] });
  }, 20_000);

  it("blames the address, and no file, for a refusal that is not the server's own", async () => {
    const statuses = [400, 404, 405, 409, 422];

    const strangers = await Promise.all(
      statuses.flatMap((status) => [uploadTo([page(status)]), uploadTo([send(0), page(status)])]),
    );

    for (const { outcome } of strangers) {
      expect(outcome).toMatchObject({ failure: { _tag: "Internal" } });
      expect(JSON.stringify(outcome)).toContain("Nothing takes photo uploads at this address");
    }

    expect(strangers.map(({ calls }) => calls.length)).toEqual(statuses.flatMap(() => [1, 2]));
  });

  it("hangs up when it is stopped", async () => {
    const { options, calls, closed } = await serve(() => "wait");
    const upload = PhotoUploads.upload(options, file, () => Effect.succeed(BYTES));
    const running = Effect.runFork(upload);

    await vi.waitFor(() => expect(calls).toHaveLength(1));
    expect(closed()).toBe(0);
    await Effect.runPromise(Fiber.interrupt(running));
    await vi.waitFor(() => expect(closed()).toBe(1));
  });

  it("leaves no timer behind a refusal it has read", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    try {
      await uploadTo([page(403)]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("says that nothing takes uploads when there is nowhere to start one", async () => {
    const { outcome, calls } = await uploadTo([refused(404, "not_found")]);

    expect(outcome).toMatchObject({ failure: { _tag: "Internal" } });
    expect(calls).toHaveLength(1);
  });

  it("gives up a server that says how far it is and takes nothing, waiting longer each time", async () => {
    const { outcome, calls, waits, passed } = await uploadTo(({ method, body }) =>
      method === "POST" ? send(4) : body === "" ? more(4) : refused(500, "internal"),
    );

    expect(outcome).toMatchObject({ failure: { _tag: "Internal" } });
    expect(waits.slice(0, 7)).toEqual([500, 1000, 2000, 4000, 8000, 10_000, 10_000]);
    expect(passed).toBeGreaterThan(100_000);
    expect(passed).toBeLessThanOrEqual(2 * 60_000);
    expect(calls.length).toBeLessThan(40);
  });

  it("gives up a server that answers well to every chunk and never has more", async () => {
    const taken = await uploadTo(({ method }) => (method === "POST" ? send(0) : more(0)));

    const moved = await uploadTo(({ method }) =>
      method === "POST" ? send(0) : refused(409, "conflict", { offset: 0 }),
    );

    expect(taken.outcome).toMatchObject({ failure: { _tag: "ProtocolError" } });
    expect(moved.outcome).toMatchObject({ failure: { _tag: "Conflict" } });
    expect(Math.max(taken.passed, moved.passed)).toBeLessThanOrEqual(2 * 60_000);
    expect(Math.max(taken.calls.length, moved.calls.length)).toBeLessThan(40);
  });

  it("goes on for as long as the server has more bytes each time", async () => {
    let had = 0;
    let refusals = 0;

    // Each chunk is refused for a minute first, so the whole file takes longer than one failure may.
    const { outcome, passed } = await uploadTo(({ method, body }) => {
      if (method === "POST") return send(0);

      if (body === "") return more(had);

      if (refusals < 9) {
        refusals += 1;

        return refused(503, "rate_limited");
      }

      refusals = 0;
      had += body.length;

      return had === BYTES.length ? [200, DONE] : more(had);
    });

    expect(outcome).toMatchObject({ success: PHOTO });
    expect(passed).toBeGreaterThan(2 * 60_000);
  });

  it("starts a file again once whose bytes the server lost, and not for ever", async () => {
    const once = await uploadTo([
      send(0),
      more(4),
      refused(409, "conflict", { offset: 0 }),
      more(4),
      more(8),
      [200, DONE],
    ]);

    const always = await uploadTo(({ method, offset }) =>
      method === "POST"
        ? send(0)
        : offset === "0"
          ? more(4)
          : refused(409, "conflict", { offset: 0 }),
    );

    expect(once.outcome).toMatchObject({ success: PHOTO });
    expect(always.outcome).toMatchObject({ failure: { _tag: "Conflict" } });
    expect(always.calls).toHaveLength(5);
  });

  it("waits for a server busy with a file as long as its size may need, and no longer", async () => {
    const busy: Answer = [423, { code: "conflict", message: "Busy" }, { "retry-after": "1" }];
    const film = PhotoFile.make({ ...file, bytes: PhotoFile.fields.bytes.make(1024 ** 3) });
    const always = ({ method }: Call) => (method === "POST" ? send(8) : busy);
    const small = await uploadTo(always);
    const large = await uploadTo(always, film);

    const started = await uploadTo([busy, busy, send(8), [200, DONE]]);
    const unstarted = await uploadTo(() => busy);

    const hashed = await uploadTo(
      (call, index) => (index === 200 ? [200, DONE] : always(call)),
      film,
    );

    for (const { outcome } of [small, large, unstarted]) {
      expect(outcome).toMatchObject({
        failure: {
          _tag: "Conflict",
          message:
            "The server is still busy with an earlier try at this file; upload it again later to see what became of it",
        },
      });
    }

    expect([small.passed, unstarted.passed]).toEqual([120_000, 120_000]);
    expect(large.passed).toBe(120_000 + 128_000);
    expect(hashed.outcome).toMatchObject({ success: PHOTO });
    expect(started.outcome).toMatchObject({ success: PHOTO });
  });

  it("waits for a server out of reach for as long as it takes when it is told to", async () => {
    const patient = await uploadTo(
      ({ body }, index) => {
        if (index === 0) return send(0);

        if (index < 60) return index % 2 === 0 ? "drop" : page(503);

        return body === "" ? more(0) : [200, DONE];
      },
      file,
      Effect.never,
    );

    expect(patient.outcome).toMatchObject({ success: PHOTO });
    expect(patient.passed).toBeGreaterThan(5 * 60_000);
    // The bytes went once, then only questions how far the upload is until one was answered.
    expect(patient.chunks.filter(([, body]) => body !== "")).toHaveLength(2);
    expect(Math.max(...patient.waits)).toBe(10_000);
  });

  it("sends bytes a line breaks on after longer and longer waits, and at once with more there", async () => {
    let broken = 0;
    let wasBusy = false;

    const { outcome, waits, chunks } = await uploadTo(
      ({ method, offset, body }) => {
        if (method === "POST") return send(0);

        const had = broken < 9 ? 0 : CHUNK;

        // After the third break the server is busy with what it got before it answers.
        if (body === "" && broken === 3 && !wasBusy) {
          wasBusy = true;

          return refused(423, "conflict");
        }

        if (body === "") return more(had);

        if (offset === "8") return [200, DONE];

        if (broken === 9 && offset === "4") {
          broken += 1;

          return "drop";
        }

        if (offset === "4") return more(8);

        broken += 1;

        return "drop";
      },
      file,
      Effect.never,
    );

    expect(outcome).toMatchObject({ success: PHOTO });
    expect(waits).toEqual([500, 1000, 2000, 1000, 4000, 8000, 16_000, 32_000, 60_000, 60_000, 500]);
    expect(chunks.filter(([, body]) => body !== "")).toHaveLength(9 + 1 + 1 + 1);
  });

  it("goes on at once when what it waits with ends", async () => {
    const { options } = await serve([send(0), "drop", more(4), more(8), [200, DONE]]);
    const { clock } = makeClock(() => Effect.never);
    let aways = 0;

    await Effect.runPromise(
      PhotoUploads.upload(
        options,
        file,
        (start, end) => Effect.succeed(BYTES.slice(start, end)),
        undefined,
        Effect.sync(() => {
          aways += 1;
        }),
      ).pipe(Effect.provideService(Clock.Clock, clock)),
    );
    expect(aways).toBe(1);
  });

  it("counts no time out of reach against a server in trouble, nor one such time for the next", async () => {
    const gone = Array.from({ length: 20 }, (): Answer => "drop");

    const { outcome, waits } = await uploadTo(
      [
        send(0),
        refused(500, "internal"),
        ...gone,
        refused(500, "internal"),
        "drop",
        more(0),
        [200, DONE],
      ],
      file,
      Effect.never,
    );

    expect(outcome).toMatchObject({ success: PHOTO });
    expect(waits.slice(0, 3)).toEqual([500, 500, 1000]);
    expect(waits.slice(-3)).toEqual([10_000, 500, 10_000]);
  });

  it.each(["start", "question"])(
    "asks less and less often for a %s that fails now this way, now that",
    async (kind) => {
      const { outcome, waits } = await uploadTo(
        ({ method, body }, index) => {
          if (index < 40 && (kind === "start" || index > 0)) {
            return index % 2 === 0 ? "drop" : refused(500, "internal");
          }

          if (method === "POST") return send(0);

          return body === "" ? more(0) : [200, DONE];
        },
        file,
        Effect.never,
      );

      expect(outcome).toMatchObject({ success: PHOTO });
      expect(waits.reduce((sum, wait) => sum + wait, 0)).toBeGreaterThan(120_000);
    },
  );

  it("gives up a server that is well and fails, also when it is to wait for one out of reach", async () => {
    const { outcome, passed } = await uploadTo(
      (_, index) => (index === 0 ? send(0) : refused(500, "internal")),
      file,
      Effect.never,
    );

    expect(outcome).toMatchObject({ failure: { _tag: "Internal" } });
    expect(passed).toBeLessThanOrEqual(120_000);
  });

  it("does not wait for a time past the one it gives up at", async () => {
    const starting = await uploadTo([refusedFor("3600")]);
    const sending = await uploadTo([send(0), refusedFor("3600")]);
    const soon = await uploadTo([send(8), refusedFor("60"), [200, DONE]]);

    for (const { outcome, passed } of [starting, sending]) {
      expect(outcome).toMatchObject({ failure: { _tag: "RateLimited", retryAfterSeconds: 3600 } });
      expect(passed).toBe(0);
    }

    expect(soon.outcome).toMatchObject({ success: PHOTO });
    expect(soon.waits).toEqual([60_000]);
  });
});

/** Gives an upload up at a server that answers as `serve` says, and answers what it was sent. */
const cancelAt = async (answers: Answers) => {
  const { options, calls } = await serve(answers);
  const { clock, passed } = makeClock();

  const outcome = await Effect.runPromise(
    PhotoUploads.cancel(options, "u1").pipe(
      Effect.provideService(Clock.Clock, clock),
      Effect.result,
    ),
  );

  return { outcome, calls, passed: passed() };
};

describe("PhotoUploads.cancel", () => {
  const busy: Answer = [423, { code: "conflict", message: "Busy" }, { "retry-after": "1" }];

  it("gives an upload up, also one that is gone or that a last request still holds", async () => {
    const given = await cancelAt([[200, { kind: "cancelled" }]]);
    const gone = await cancelAt([refused(404, "not_found")]);
    const held = await cancelAt([busy, busy, [200, { kind: "cancelled" }]]);

    for (const { outcome } of [given, gone, held]) {
      expect(outcome).toMatchObject({ _tag: "Success" });
    }

    expect(given.calls).toMatchObject([
      { method: "DELETE", path: "/api/photos/uploads/u1", body: "" },
    ]);
    expect(held.calls).toHaveLength(3);
  });

  it("says when it could not, and does not wait long for a busy server", async () => {
    const refusedAt = await cancelAt([refused(403, "forbidden")]);
    const elsewhere = await cancelAt([page(404)]);
    const held = await cancelAt(() => busy);

    expect(refusedAt.outcome).toMatchObject({ failure: { _tag: "Forbidden" } });
    expect(elsewhere.outcome).toMatchObject({ failure: { _tag: "NotFound" } });
    expect(held.outcome).toMatchObject({ failure: { _tag: "Conflict" } });
    expect(held.passed).toBe(30_000);
  });
});
