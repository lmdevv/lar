import * as fc from "fast-check";
import { Cause, Effect, Exit, Option, Schema, Stream } from "effect";
import { assert, describe, expect, it } from "vitest";

import { classify, Completion } from "./core-calls.ts";
import fixtures from "./function-log-fixtures/entries.json" with { type: "json" };
import {
  CUT,
  ERROR_HEAD,
  ERROR_TAIL,
  FIELD_MAX,
  PageMalformed,
  readPage,
} from "./function-log-page.ts";
import type { KeptPage } from "./function-log-page.ts";

const encoder = new TextEncoder();

/** The longest string V8 can build, which a page read whole into one string cannot pass. */
const STRING_LIMIT = 0x1fffffe8;

/** The fields the follower decodes from an entry, as the classifier's schema names them. */
const READ_FIELDS = Object.keys(Completion.fields);

const exitOf = <E>(
  body: Stream.Stream<Uint8Array, E>,
): Promise<Exit.Exit<KeptPage, E | PageMalformed>> => Effect.runPromiseExit(readPage(body));

const pageOf = async <E>(body: Stream.Stream<Uint8Array, E>): Promise<KeptPage> => {
  const exit = await exitOf(body);

  assert(
    Exit.isSuccess(exit),
    `expected a page, got ${Exit.isFailure(exit) ? Cause.pretty(exit.cause) : ""}`,
  );

  return exit.value;
};

/** `text` as a body that arrives cut at each of `cuts`, fractions of its length. */
const chunked = (text: string, cuts: ReadonlyArray<number>): Stream.Stream<Uint8Array> => {
  const bytes = encoder.encode(text);

  const at = [...new Set(cuts.map((cut) => Math.floor(cut * bytes.length)))].toSorted(
    (a, b) => a - b,
  );

  return Stream.fromIterable(
    [0, ...at].flatMap((from, index) => {
      const chunk = bytes.subarray(from, at[index] ?? bytes.length);

      return chunk.length > 0 ? [chunk] : [];
    }),
  );
};

const cuts = fc.array(fc.double({ min: 0, max: 1, noNaN: true }), { maxLength: 40 });

type Fixture = (typeof fixtures)[keyof typeof fixtures];

/** `entry` with only the fields the follower reads. */
const readFieldsOf = (entry: Fixture) =>
  Object.fromEntries(Object.entries(entry).filter(([field]) => READ_FIELDS.includes(field)));

const decodeCompletion = Schema.decodeUnknownSync(Completion);

/** The line the classifier makes of `completion`, as a function the core has. */
const classified = (completion: Completion) =>
  classify(completion, 1000, new Set([completion.identifier]));

/** Fixture `name` with its error grown by `grow`. */
const grown = (name: keyof typeof fixtures, grow: (error: string) => string) => {
  const entry = fixtures[name];

  return { ...entry, error: grow(entry.error ?? "") };
};

/** How many bytes `text` takes between a JSON string's quotes. */
const encodedBytes = (text: string): number => encoder.encode(JSON.stringify(text)).length - 2;

const entries = Object.values(fixtures);

describe("readPage", () => {
  it("keeps the fields the follower reads from each entry, whatever chunks the body comes in", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.subarray(entries, { minLength: 0 }),
        fc.jsonValue({ maxDepth: 4 }),
        fc.constantFrom(0, 2),
        cuts,
        async (picked, noise, indent, at) => {
          const newCursor = 1796926397658.1736;

          const body = JSON.stringify(
            {
              noise,
              entries: picked.map((entry) => ({ noise, ...entry, more: noise })),
              newCursor,
            },
            null,
            indent,
          );

          const page = await pageOf(chunked(body, at));

          expect(page.newCursor).toBe(newCursor);
          expect(page.entries).toEqual(picked.map(readFieldsOf));
        },
      ),
      { numRuns: 200 },
    );
  });

  it("cuts a long string to its start and its end, at whole characters, whatever its escapes", async () => {
    const unit = fc.constantFrom(
      "a",
      "Z",
      "0",
      " ",
      '"',
      "\\",
      "/",
      "\n",
      "\t",
      "\u0001",
      "é",
      "語",
      "😀",
      " ",
    );

    await fc.assert(
      fc.asyncProperty(fc.string({ unit, maxLength: 20_000 }), cuts, async (text, at) => {
        const body = JSON.stringify({
          entries: [{ kind: "Completion", identifier: text, error: text }],
          newCursor: 1,
        });

        const [entry] = (await pageOf(chunked(body, at))).entries;
        const error = String(entry?.["error"]);
        const identifier = String(entry?.["identifier"]);

        if (encodedBytes(text) <= ERROR_HEAD + ERROR_TAIL) expect(error).toBe(text);
        else {
          const [head = "", tail = "", ...rest] = error.split(CUT);

          expect(rest).toEqual([]);
          expect(text.startsWith(head)).toBe(true);
          expect(text.endsWith(tail)).toBe(true);
          expect(encodedBytes(head)).toBeLessThanOrEqual(ERROR_HEAD);
          expect(encodedBytes(head)).toBeGreaterThan(ERROR_HEAD - 6);
          expect(encodedBytes(tail)).toBeLessThanOrEqual(ERROR_TAIL);
        }

        if (encodedBytes(text) <= FIELD_MAX) expect(identifier).toBe(text);
        else {
          expect(identifier.endsWith(CUT)).toBe(true);
          expect(text.startsWith(identifier.slice(0, -CUT.length))).toBe(true);
          expect(encodedBytes(identifier.slice(0, -CUT.length))).toBeLessThanOrEqual(FIELD_MAX);
        }
      }),
      { numRuns: 300 },
    );
  });

  it("keeps what classifies an entry whose error holds megabytes", async () => {
    const cases = [
      grown("invalidBareString", (error) =>
        error.replace("zqxmarkbarestring", "C".repeat(16 << 20)),
      ),
      grown("failedThrow", (error) => error.replace("\n", `${"x".repeat(5 << 20)}\n`)),
      grown("refusedOverWebsocket", (error) => error.replace('"}', `${"y".repeat(5 << 20)}"}`)),
    ];

    const pages = await Promise.all(
      cases.map((entry) =>
        pageOf(chunked(JSON.stringify({ entries: [entry], newCursor: 1 }), [0.25, 0.5, 0.75])),
      ),
    );

    cases.forEach((entry, index) => {
      const [kept = {}] = pages[index]?.entries ?? [];
      const line = Option.getOrThrow(classified(decodeCompletion(kept)));
      const whole = Option.getOrThrow(classified(decodeCompletion(entry)));

      expect(String(kept["error"]).length).toBeLessThan(ERROR_HEAD + ERROR_TAIL);
      expect({ ...line, error: null }).toEqual({ ...whole, error: null });
      expect(line.error?.slice(0, 40)).toBe(whole.error?.slice(0, 40));
    });
  });

  it("reads a page larger than the longest string JavaScript holds, keeping kilobytes of it", async () => {
    const argument = new Uint8Array(1 << 20).fill(0x43);
    const big = fixtures.invalidBareString;
    const [before = "", after = ""] = JSON.stringify(big).split("zqxmarkbarestring");
    const failure = fixtures.failedThrow;
    const megabytesEach = 16;
    const calls = Math.ceil(STRING_LIMIT / (megabytesEach << 20)) + 1;
    let total = 0;

    function* body(): Generator<Uint8Array> {
      yield encoder.encode('{"entries":[');

      for (let call = 0; call < calls; call++) {
        yield encoder.encode(`${call === 0 ? "" : ","}${before}`);

        for (let megabyte = 0; megabyte < megabytesEach; megabyte++) {
          total += argument.length;
          yield argument;
        }

        yield encoder.encode(after);
      }

      yield encoder.encode(`,${JSON.stringify(failure)}],"newCursor":7}`);
    }

    const page = await pageOf(Stream.fromIterable(body()));

    expect(total).toBeGreaterThan(STRING_LIMIT);
    expect(page.entries).toHaveLength(calls + 1);
    expect(page.entries.at(-1)).toEqual(readFieldsOf(failure));
    expect(page.newCursor).toBe(7);

    for (const entry of page.entries.slice(0, -1)) {
      expect(entry["identifier"]).toBe(big.identifier);
      expect(String(entry["error"])).toMatch(/^ArgumentValidationError: [^…]+"C+…C+"\n\n$/u);
      expect(String(entry["error"]).length).toBeLessThan(ERROR_HEAD + ERROR_TAIL);
    }
  });

  it("fails a body that is not a whole page as malformed", async () => {
    const page = JSON.stringify({ entries: [fixtures.failedThrow, fixtures.cron], newCursor: 3 });

    const bodies = [
      "",
      "not json",
      "[]",
      '{"entries":{},"newCursor":1}',
      '{"entries":[],"newCursor":1} trailing',
      '{"entries":[{"error":"bad \\x escape"}],"newCursor":1}',
      `{"entries":[],"newCursor":${"1".repeat(80)}}`,
      '{"entries":[] "newCursor":1}',
      ...Array.from({ length: page.length }, (_, end) => page.slice(0, end)),
    ];

    const exits = await Promise.all(bodies.map((body) => exitOf(chunked(body, [0.5]))));

    bodies.forEach((body, index) => {
      const exit = exits[index];

      assert(
        exit !== undefined && Exit.isFailure(exit),
        `read ${JSON.stringify(body.slice(0, 80))} as a page`,
      );
      expect(
        Option.map(Exit.findErrorOption(exit), (error) => error instanceof PageMalformed),
      ).toEqual(Option.some(true));
    });
  });

  it("fails with the body's own error when the body breaks off", async () => {
    class BodyCut extends Schema.TaggedError<BodyCut, { readonly brand: unique symbol }>()(
      "BodyCut",
      {},
    ) {}

    const half = encoder
      .encode(JSON.stringify({ entries: [fixtures.failedThrow], newCursor: 3 }))
      .subarray(0, 300);

    const exit = await exitOf(Stream.concat(Stream.make(half), Stream.fail(new BodyCut())));

    expect(Option.map(Exit.findErrorOption(exit), (error) => error instanceof BodyCut)).toEqual(
      Option.some(true),
    );
  });
});
