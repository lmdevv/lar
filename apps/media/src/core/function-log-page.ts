/**
 * One page of the core's Convex function log (`GET /api/stream_function_logs`), read as its body
 * streams in. The backend copies what a caller sent into the entry of the call, such as arguments
 * it refused, up to the 16 MiB its HTTP API accepts, and a page holds every entry since the cursor,
 * so a page can run to gigabytes. The reader keeps only what the follower reads of each entry
 * (`KEPT_FIELDS`): a string cut to its first `FIELD_MAX` bytes, an `error` to its first
 * `ERROR_HEAD` and last `ERROR_TAIL` bytes, which hold the first line and the stack frames that end
 * it, and every other value passed by without being copied, so what it holds does not grow with
 * the page. A cut string is joined at `CUT`, which no function name, request id, or word the
 * follower matches contains, so a cut value never passes for a whole one.
 */
import { Effect, Predicate, Schema, Stream } from "effect";

/** The most bytes a kept string other than `error` holds before it is cut. */
export const FIELD_MAX = 512;

/** The bytes an `error` keeps from its start, for its first line, before it is cut. */
export const ERROR_HEAD = 4096;

/** The bytes an `error` keeps from its end, for the stack frames that end it, when it is cut. */
export const ERROR_TAIL = 8192;

/** Where a kept string was cut. */
export const CUT = "…";

/** The fields of an entry the follower reads (`Completion` in `core-calls.ts`). */
const KEPT_FIELDS: ReadonlySet<string> = new Set([
  "kind",
  "udfType",
  "identifier",
  "caller",
  "identityType",
  "timestamp",
  "executionTime",
  "error",
  "willRetry",
  "requestId",
  "executionId",
  "parentExecutionId",
]);

/** What a kept field holds when the page gave it an object or an array, which no kept field is. */
const NESTED: ReadonlyArray<never> = Object.freeze([]);

/** A kept value: a scalar as the page holds it, or `NESTED` for an object or an array. */
type Kept = string | number | boolean | null | typeof NESTED;

/** An entry's kept fields; none for an entry that is not an object, which is no call. */
type KeptEntry = Readonly<Partial<Record<string, Kept>>>;

/** A page as the reader keeps it; `Page` in `core-call-log.ts` decodes it. */
export interface KeptPage {
  readonly newCursor: Kept | undefined;
  readonly entries: ReadonlyArray<KeptEntry>;
}

/** A body that is not a page: not JSON, cut short, or not an object of entries. */
export class PageMalformed extends Schema.TaggedError<
  PageMalformed,
  { readonly brand: unique symbol }
>()("PageMalformed", {}) {}

/** Thrown inside the parser, and turned into `PageMalformed` where it is driven. */
class Malformed extends Error {}

const [
  QUOTE,
  BACKSLASH,
  OPEN_OBJECT,
  CLOSE_OBJECT,
  OPEN_ARRAY,
  CLOSE_ARRAY,
  COMMA,
  COLON,
  LETTER_U,
] = [0x22, 0x5c, 0x7b, 0x7d, 0x5b, 0x5d, 0x2c, 0x3a, 0x75] as const;

/** A number longer than this is not one the backend writes. */
const NUMBER_MAX = 64;

const JSON_NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/u;

const isSpace = (byte: number): boolean =>
  byte === 0x20 || byte === 0x0a || byte === 0x0d || byte === 0x09;

const isNumberByte = (byte: number): boolean =>
  (byte >= 0x30 && byte <= 0x39) ||
  byte === 0x2d ||
  byte === 0x2b ||
  byte === 0x2e ||
  byte === 0x45 ||
  byte === 0x65;

/** A byte that continues a UTF-8 character rather than starting one. */
const isContinuation = (byte: number): boolean => byte >= 0x80 && byte < 0xc0;

/** How many bytes the UTF-8 character `byte` starts takes; 1 for a byte that starts none. */
const utf8Width = (byte: number): number =>
  byte >= 0xf0 && byte < 0xf8 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 && byte < 0xe0 ? 2 : 1;

const utf8 = new TextDecoder();

/** The text of `raw`, the bytes between a JSON string's quotes, with its escapes read. */
const textOf = (raw: Uint8Array): string => {
  let text: unknown;

  try {
    text = JSON.parse(`"${utf8.decode(raw)}"`);
  } catch {
    throw new Malformed();
  }

  if (!Predicate.isString(text)) throw new Malformed();

  return text;
};

/**
 * Where a string's first bytes can be cut: after the last whole escape and whole UTF-8 character
 * that `head`, which starts at the string's start, holds.
 */
const headEnd = (head: Uint8Array): number => {
  let at = 0;

  while (at < head.length) {
    const byte = head[at] ?? 0;

    const width = byte === BACKSLASH ? (head[at + 1] === LETTER_U ? 6 : 2) : utf8Width(byte);

    if (at + width > head.length) return at;

    at += width;
  }

  return at;
};

/**
 * Where a string's last bytes, `tail`, can be read from: the first byte that starts a character
 * with no backslash in the five bytes before it. An escape runs at most six bytes from its
 * backslash (`\uXXXX`), so such a byte is outside every escape, whatever came before `tail`.
 */
const tailStart = (tail: Uint8Array): number => {
  for (let at = 6; at < tail.length; at++) {
    if (!isContinuation(tail[at] ?? 0) && !tail.subarray(at - 5, at).includes(BACKSLASH)) return at;
  }

  return tail.length;
};

/** Takes the bytes of one string, in order, as the scanner finds them. */
interface Sink {
  readonly take: (chunk: Uint8Array, from: number, to: number) => void;
  readonly text: () => string;
}

/** Keeps a string's first `max` bytes. */
const headSink = (max: number): Sink => {
  const head = new Uint8Array(max);
  let held = 0;
  let total = 0;

  return {
    take: (chunk, from, to) => {
      const room = Math.min(to - from, max - held);

      if (room > 0) head.set(chunk.subarray(from, from + room), held);

      held += Math.max(room, 0);
      total += to - from;
    },
    text: () => {
      const kept = head.subarray(0, held);

      return total === held ? textOf(kept) : `${textOf(kept.subarray(0, headEnd(kept)))}${CUT}`;
    },
  };
};

/** Keeps a string's first `headMax` and last `tailMax` bytes. */
const headTailSink = (headMax: number, tailMax: number): Sink => {
  const head = new Uint8Array(headMax);
  const tail = new Uint8Array(tailMax);
  let headHeld = 0;
  let tailHeld = 0;
  let total = 0;

  return {
    take: (chunk, from, to) => {
      const room = Math.min(to - from, headMax - headHeld);

      if (room > 0) head.set(chunk.subarray(from, from + room), headHeld);

      headHeld += Math.max(room, 0);

      const rest = chunk.subarray(from + Math.max(room, 0), to);

      if (rest.length >= tailMax) {
        tail.set(rest.subarray(rest.length - tailMax));
        tailHeld = tailMax;
      } else if (rest.length > 0) {
        const keep = Math.min(tailHeld, tailMax - rest.length);

        tail.copyWithin(0, tailHeld - keep, tailHeld);
        tail.set(rest, keep);
        tailHeld = keep + rest.length;
      }

      total += to - from;
    },
    text: () => {
      const kept = head.subarray(0, headHeld);
      const end = tail.subarray(0, tailHeld);

      if (total === headHeld + tailHeld) {
        const whole = new Uint8Array(total);

        whole.set(kept);
        whole.set(end, headHeld);

        return textOf(whole);
      }

      return `${textOf(kept.subarray(0, headEnd(kept)))}${CUT}${textOf(end.subarray(tailStart(end)))}`;
    },
  };
};

/** The body's bytes, one chunk at a time, and how far the parser has read. */
interface Input {
  chunk: Uint8Array;
  at: number;
  ended: boolean;
}

/** A step of the parser: it yields for the next chunk, which is `undefined` at the body's end. */
type Parse<A> = Generator<void, A, Uint8Array | undefined>;

const byteAt = (input: Input): number => input.chunk[input.at] ?? -1;

/** Whether a byte is left to read, asking for chunks until one has one or the body ends. */
function* more(input: Input): Parse<boolean> {
  while (input.at >= input.chunk.length) {
    if (input.ended) return false;

    const next = yield;

    if (next === undefined) input.ended = true;
    else {
      input.chunk = next;
      input.at = 0;
    }
  }

  return true;
}

/** The next byte that is not white space, left unread. */
function* peek(input: Input): Parse<number> {
  for (;;) {
    if (!(yield* more(input))) throw new Malformed();

    const byte = byteAt(input);

    if (!isSpace(byte)) return byte;

    input.at++;
  }
}

function* expect(input: Input, byte: number): Parse<void> {
  if ((yield* peek(input)) !== byte) throw new Malformed();

  input.at++;
}

/** Backslashes just before `to`, back to `from`, plus `carried` ones before `from` if they reach it. */
const backslashesBefore = (
  chunk: Uint8Array,
  from: number,
  to: number,
  carried: number,
): number => {
  let at = to;

  while (at > from && chunk[at - 1] === BACKSLASH) at--;

  return to - at + (at === from ? carried : 0);
};

/**
 * Reads a string after its opening quote up to and past its closing one, handing its bytes to
 * `sink` in order. A quote ends the string unless an odd run of backslashes comes just before it,
 * so the scan looks only at quotes and the backslashes before each, and copies nothing itself.
 */
function* scanString(input: Input, sink: Sink | undefined): Parse<void> {
  let carried = 0;

  for (;;) {
    if (!(yield* more(input))) throw new Malformed();

    const { chunk } = input;
    let from = input.at;

    for (;;) {
      const quote = chunk.indexOf(QUOTE, from);
      const to = quote === -1 ? chunk.length : quote;
      const backslashes = backslashesBefore(chunk, from, to, carried);

      if (quote === -1) {
        sink?.take(chunk, input.at, chunk.length);
        input.at = chunk.length;
        carried = backslashes;

        break;
      }

      if (backslashes % 2 === 0) {
        sink?.take(chunk, input.at, quote);
        input.at = quote + 1;

        return;
      }

      from = quote + 1;
      carried = 0;
    }
  }
}

function* literal(input: Input, word: string): Parse<void> {
  for (let index = 0; index < word.length; index++) {
    if (!(yield* more(input)) || byteAt(input) !== word.charCodeAt(index)) throw new Malformed();

    input.at++;
  }
}

function* number(input: Input): Parse<number> {
  let text = "";

  while ((yield* more(input)) && isNumberByte(byteAt(input))) {
    text += String.fromCharCode(byteAt(input));
    input.at++;

    if (text.length > NUMBER_MAX) throw new Malformed();
  }

  if (!JSON_NUMBER.test(text)) throw new Malformed();

  return Number(text);
}

/** Passes an object or an array, with everything in it, copying nothing. */
function* passNested(input: Input): Parse<void> {
  let depth = 0;

  for (;;) {
    if (!(yield* more(input))) throw new Malformed();

    const { chunk } = input;

    while (input.at < chunk.length) {
      const byte = chunk[input.at] ?? -1;

      input.at++;

      if (byte === QUOTE) {
        yield* scanString(input, undefined);

        break;
      }

      if (byte === OPEN_OBJECT || byte === OPEN_ARRAY) depth++;
      else if (byte === CLOSE_OBJECT || byte === CLOSE_ARRAY) {
        depth--;

        if (depth === 0) return;
      }
    }
  }
}

/** Reads one value: a kept scalar, a string through `sink`, or `NESTED` for one it passed. */
function* value(input: Input, sink: () => Sink | undefined): Parse<Kept> {
  const byte = yield* peek(input);

  if (byte === QUOTE) {
    input.at++;

    const kept = sink();

    yield* scanString(input, kept);

    return kept?.text() ?? NESTED;
  }

  if (byte === OPEN_OBJECT || byte === OPEN_ARRAY) {
    yield* passNested(input);

    return NESTED;
  }

  if (byte === 0x74) {
    yield* literal(input, "true");

    return true;
  }

  if (byte === 0x66) {
    yield* literal(input, "false");

    return false;
  }

  if (byte === 0x6e) {
    yield* literal(input, "null");

    return null;
  }

  return yield* number(input);
}

const noSink = (): undefined => undefined;

const fieldSink = (): Sink => headSink(FIELD_MAX);

/** An object's key, cut to `FIELD_MAX` bytes like any kept string. */
function* key(input: Input): Parse<string> {
  if ((yield* peek(input)) !== QUOTE) throw new Malformed();

  input.at++;

  const sink = fieldSink();

  yield* scanString(input, sink);

  return sink.text();
}

/** Reads an object's members, handing each key to `member`, which reads its value. */
function* members(input: Input, member: (key: string) => Parse<void>): Parse<void> {
  yield* expect(input, OPEN_OBJECT);

  if ((yield* peek(input)) === CLOSE_OBJECT) {
    input.at++;

    return;
  }

  for (;;) {
    const name = yield* key(input);

    yield* expect(input, COLON);
    yield* member(name);

    const next = yield* peek(input);

    input.at++;

    if (next === CLOSE_OBJECT) return;

    if (next !== COMMA) throw new Malformed();
  }
}

/** Reads an array's elements, calling `element` for each. */
function* elements(input: Input, element: () => Parse<void>): Parse<void> {
  yield* expect(input, OPEN_ARRAY);

  if ((yield* peek(input)) === CLOSE_ARRAY) {
    input.at++;

    return;
  }

  for (;;) {
    yield* element();

    const next = yield* peek(input);

    input.at++;

    if (next === CLOSE_ARRAY) return;

    if (next !== COMMA) throw new Malformed();
  }
}

function* entry(input: Input): Parse<KeptEntry> {
  if ((yield* peek(input)) !== OPEN_OBJECT) {
    yield* value(input, noSink);

    return {};
  }

  const kept: Partial<Record<string, Kept>> = {};

  yield* members(input, function* (name) {
    if (KEPT_FIELDS.has(name)) {
      kept[name] = yield* value(input, () =>
        name === "error" ? headTailSink(ERROR_HEAD, ERROR_TAIL) : headSink(FIELD_MAX),
      );
    } else yield* value(input, noSink);
  });

  return kept;
}

function* page(input: Input): Parse<KeptPage> {
  let newCursor: Kept | undefined;
  const entries: Array<KeptEntry> = [];

  yield* members(input, function* (name) {
    if (name === "newCursor") newCursor = yield* value(input, fieldSink);
    else if (name === "entries") {
      yield* elements(input, function* () {
        entries.push(yield* entry(input));
      });
    } else yield* value(input, noSink);
  });

  while (yield* more(input)) {
    if (!isSpace(byteAt(input))) throw new Malformed();

    input.at++;
  }

  return { newCursor, entries };
}

/**
 * Reads the page `body` streams, holding one chunk of it and what `KEPT_FIELDS` keeps; fails with
 * the stream's own error when the stream fails, and `PageMalformed` when the body is not a page.
 */
export const readPage = <E>(
  body: Stream.Stream<Uint8Array, E>,
): Effect.Effect<KeptPage, E | PageMalformed> =>
  Effect.suspend(() => {
    const parser = page({ chunk: new Uint8Array(0), at: 0, ended: false });

    const feed = (chunk: Uint8Array | undefined): IteratorResult<void, KeptPage> | undefined => {
      try {
        return parser.next(chunk);
      } catch (error) {
        if (error instanceof Malformed) return undefined;

        throw error;
      }
    };

    feed(undefined);

    return body.pipe(
      Stream.runForEach((chunk) =>
        feed(chunk) === undefined ? Effect.fail(new PageMalformed()) : Effect.void,
      ),
      Effect.flatMap(() => {
        const end = feed(undefined);

        return end?.done === true ? Effect.succeed(end.value) : Effect.fail(new PageMalformed());
      }),
    );
  });
