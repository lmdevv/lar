import { DOMParser } from "@xmldom/xmldom";
import { Effect, Stream } from "effect";

import { RadioError, type Source } from "./source.ts";

/** Maximum response size of a station list or HLS playlist. */
export const MANIFEST_BYTES = 256 * 1024;

const MAX_ENTRIES = 64;

const invalid = () => new RadioError({ reason: "invalid-playlist" });

const asx = (text: string): ReadonlyArray<string> => {
  if (/<!DOCTYPE|<!ENTITY/iu.test(text)) return [];

  const doc = new DOMParser({
    onError: () => {
      throw invalid();
    },
  }).parseFromString(text, "application/xml");

  if (doc.documentElement?.localName?.toLowerCase() !== "asx") return [];

  const links: Array<string> = [];

  const extras: Array<string> = [];

  for (const element of Array.from(doc.getElementsByTagName("*"))) {
    const name = element.localName?.toLowerCase();
    const targets = name === "ref" || name === "entryref" ? links : extras;

    for (const attribute of Array.from(element.attributes)) {
      if (attribute.localName?.toLowerCase() === "href") targets.push(attribute.value);
    }
  }

  return links.length === 0 ? [] : [...links, ...extras];
};

const entries = (text: string): ReadonlyArray<string> => {
  if (text.startsWith("<")) return asx(text);

  const lines = text.split(/[\r\n]+/u);
  const links: Array<string> = [];
  const pls = /^\[playlist\]/iu.test(text) || /^file\d+\s*=/iu.test(text);

  for (const raw of lines) {
    const line = raw.trim();

    if (pls) {
      const file = /^file\d+\s*=(.*)$/iu.exec(line)?.[1];

      if (file !== undefined) links.push(file.trim());
    } else if (line !== "" && !line.startsWith("#")) {
      links.push(line);
    }
  }

  return links;
};

/** The byte budget also applies to chunked responses without Content-Length. */
export const readBounded = Effect.fnUntraced(
  function* <E>(body: Stream.Stream<Uint8Array, E>, limit: number) {
    const bytes = new Uint8Array(limit);

    const size = yield* Stream.runFoldEffect(
      body,
      () => 0,
      (offset, chunk) => {
        if (offset + chunk.length > limit) return Effect.fail(invalid());

        bytes.set(chunk, offset);

        return Effect.succeed(offset + chunk.length);
      },
    );

    return bytes.slice(0, size);
  },
  (effect) =>
    effect.pipe(
      Effect.timeoutOrElse({
        duration: "15 seconds",
        orElse: () => Effect.fail(new RadioError({ reason: "timeout" })),
      }),
    ),
);

/** A station list chooses its first entry after every destination passes policy. */
export const readPlaylist = Effect.fnUntraced(function* (
  source: Source,
  validate: (url: string) => Effect.Effect<void, RadioError>,
) {
  const body = yield* readBounded(source.body, MANIFEST_BYTES);
  const text = new TextDecoder().decode(body).trim();

  if (/^#EXT-X-/imu.test(text)) {
    return { ...source, contentType: "application/vnd.apple.mpegurl", body: Stream.make(body) };
  }

  const links = yield* Effect.try({ try: () => entries(text), catch: invalid });

  if (links.length > MAX_ENTRIES) return yield* invalid();

  const urls = yield* Effect.forEach(
    links,
    (link) => {
      const url = URL.parse(link, source.url);

      if (url === null || link === "") return Effect.fail(invalid());

      return Effect.as(validate(url.href), url.href);
    },
    { concurrency: 4 },
  );

  return urls[0] ?? (yield* invalid());
});
