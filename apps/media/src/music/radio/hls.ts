import { isUtf8 } from "node:buffer";
import { createHmac, randomBytes } from "node:crypto";

import {
  Cache,
  Duration,
  Effect,
  Exit,
  Option,
  Predicate,
  RcMap,
  Redacted,
  type Scope,
} from "effect";

import { MANIFEST_BYTES, readBounded } from "./playlists.ts";
import * as Source from "./source.ts";
import { RadioError } from "./source.ts";

/** A rewritten playlist or bounded media segment ready to send to one listener. */
export interface Payload {
  readonly contentType: string;
  readonly bytes: Uint8Array;
}

/** Each request must already have live access to this station and its current URL. */
interface Station {
  readonly root: (
    stationId: string,
    url: string,
    manifest: Source.Source,
    ticket: Redacted.Redacted,
  ) => Effect.Effect<Payload, RadioError>;
  readonly child: (
    stationId: string,
    url: string,
    id: string,
    ticket: Redacted.Redacted,
  ) => Effect.Effect<Payload, RadioError>;
}

const SEGMENT_BYTES = 4 * 1024 * 1024;

const MANIFEST_TYPE = "application/vnd.apple.mpegurl";

const invalid = () => new RadioError({ reason: "invalid-playlist" });

const gone = () => new RadioError({ reason: "gone" });

type Kind = "manifest" | "segment";

interface Link {
  readonly prefix: string;
  readonly kind: Kind;
  readonly url: string;
}

type Playlist = ReadonlyArray<string | Link>;

interface Target {
  readonly stationId: string;
  readonly stationUrl: string;
  readonly url: string;
  readonly kind: Kind;
}

const plainTag =
  /^#EXT-X-(?:(?:VERSION|TARGETDURATION|MEDIA-SEQUENCE|DISCONTINUITY-SEQUENCE):\d+|PROGRAM-DATE-TIME:[\dT:.+Z-]+|PLAYLIST-TYPE:(?:VOD|EVENT)|INDEPENDENT-SEGMENTS|DISCONTINUITY|GAP|ENDLIST)$/u;

const attributes = new Set([
  "TYPE",
  "NAME",
  "GROUP-ID",
  "DEFAULT",
  "AUTOSELECT",
  "LANGUAGE",
  "CHANNELS",
  "BANDWIDTH",
  "AVERAGE-BANDWIDTH",
  "CODECS",
  "AUDIO",
  "RESOLUTION",
  "FRAME-RATE",
]);

const attributeLine = (line: string, tag: string, base: string): string | Link | null => {
  const fields = new Map<string, string>();
  const pattern = /([A-Z-]+)=("[^"]*"|[\w.-]+)(,|$)/uy;
  let cursor = tag.length + 1;

  while (cursor < line.length) {
    pattern.lastIndex = cursor;
    const match = pattern.exec(line);
    const name = match?.[1];
    const value = match?.[2];

    if (name === undefined || value === undefined || fields.has(name)) return null;

    if (name !== "URI" && (!attributes.has(name) || !/^["\w .,+/-]+$/u.test(value))) return null;

    fields.set(name, value);
    cursor = pattern.lastIndex;
  }

  if (fields.size === 0 || line.endsWith(",")) return null;

  if (tag === "#EXT-X-MEDIA" && fields.get("TYPE") !== "AUDIO") return null;

  const uri = fields.get("URI");
  fields.delete("URI");

  const rest = Array.from(fields, ([name, value]) => `${name}=${value}`);
  const prefix = `${tag}:${rest.join(",")}`;

  if (tag === "#EXT-X-STREAM-INF") {
    return uri === undefined && /^\d+$/u.test(fields.get("BANDWIDTH") ?? "") ? prefix : null;
  }

  if (uri === undefined) return tag === "#EXT-X-MEDIA" ? prefix : null;

  if (!uri.startsWith('"') || uri.slice(1, -1).trim() === "") return null;

  const target = URL.parse(uri.slice(1, -1), base);

  return target === null
    ? null
    : {
        prefix: `${prefix}${rest.length === 0 ? "" : ","}URI="`,
        kind: tag === "#EXT-X-MAP" ? "segment" : "manifest",
        url: target.href,
      };
};

const parse = (
  bytes: Uint8Array,
  base: string,
  level: "root" | "variant",
): Playlist | RadioError => {
  if (!isUtf8(bytes)) return invalid();

  const lines = new TextDecoder().decode(bytes).split(/\r?\n/u);
  const [header = ""] = lines;

  if (header.length > 4096 || !/^ *#EXTM3U$/u.test(header) || lines.length > 4096) return invalid();

  const output: Array<string | Link> = ["#EXTM3U"];
  let next: Kind | undefined;
  let kind: Kind | undefined;
  let links = 0;

  for (const line of lines.slice(1)) {
    if (line.length === 0) continue;

    if (line.length > 4096 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(line)) return invalid();

    if (!line.startsWith("#")) {
      const target = URL.parse(line, base);

      if (next === undefined || target === null || line.trim() !== line) return invalid();

      if (kind !== undefined && next !== kind) return invalid();

      if (level === "variant" && next === "manifest") return invalid();

      output.push({ prefix: "", url: target.href, kind: next });
      links++;
      kind = next;
      next = undefined;
      continue;
    }

    if (!line.startsWith("#EXT")) continue;

    if (plainTag.test(line)) {
      output.push(line);
      continue;
    }

    if (line === "#EXT-X-KEY:METHOD=NONE") continue;

    if (/^#EXT-X-(?:SESSION-)?KEY:/u.test(line)) return new RadioError({ reason: "drm" });

    if (next !== undefined) return invalid();

    const duration = /^#EXTINF:(\d+(?:\.\d+)?),/u.exec(line);

    if (duration !== null) {
      output.push(duration[0]);
      next = "segment";
      continue;
    }

    const tag = line.split(":", 1)[0];

    if (tag !== "#EXT-X-STREAM-INF" && tag !== "#EXT-X-MEDIA" && tag !== "#EXT-X-MAP") {
      return new RadioError({ reason: "unsupported" });
    }

    const entry = attributeLine(line, tag, base);

    if (entry === null) return invalid();

    if (!Predicate.isString(entry)) {
      if (level === "variant" && entry.kind === "manifest") return invalid();
      links++;
    }

    if (tag === "#EXT-X-STREAM-INF") next = "manifest";
    output.push(entry);
  }

  return next !== undefined || kind === undefined || links > 256 ? invalid() : output;
};

/** Keeps child locations on the server. Cached bytes and playlists never include a Lar ticket. */
const makeStation: Effect.Effect<Station, never, Source.Service> = Effect.gen(function* () {
  const source = yield* Source.Service;
  const secret = yield* Effect.sync(() => randomBytes(32));

  const locations = yield* Cache.make<string, Target, RadioError>({
    // Four full 256-link playlists per active station.
    capacity: 1024,
    timeToLive: "2 minutes",
    lookup: () => Effect.fail(gone()),
  });

  const manifest = Effect.fnUntraced(function* (
    response: Source.Source,
    level: "root" | "variant",
  ) {
    const lines = parse(yield* readBounded(response.body, MANIFEST_BYTES), response.url, level);

    if (lines instanceof RadioError) return yield* lines;

    yield* Effect.forEach(
      lines,
      (line) => (Predicate.isString(line) ? Effect.void : source.validate(line.url)),
      { concurrency: 4, discard: true },
    ).pipe(
      Effect.timeoutOrElse({
        duration: "15 seconds",
        orElse: () => Effect.fail(new RadioError({ reason: "timeout" })),
      }),
    );

    return lines;
  });

  const render = Effect.fnUntraced(function* (
    lines: Playlist,
    stationId: string,
    stationUrl: string,
    ticket: Redacted.Redacted,
  ) {
    const result: Array<string> = [];

    for (const line of lines) {
      if (Predicate.isString(line)) {
        result.push(line);
        continue;
      }

      const target: Target = { stationId, stationUrl, kind: line.kind, url: line.url };
      const id = createHmac("sha256", secret).update(JSON.stringify(target)).digest("hex");

      yield* Cache.set(locations, id, target);

      const path = `/media/radio/${encodeURIComponent(stationId)}/hls/${id}?ticket=${encodeURIComponent(Redacted.value(ticket))}`;
      result.push(line.prefix === "" ? path : `${line.prefix}${path}"`);
    }

    return { contentType: MANIFEST_TYPE, bytes: Buffer.from(`${result.join("\n")}\n`) };
  });

  const fetch = Effect.fnUntraced(function* (id: string) {
    const target = yield* Cache.get(locations, id);
    const response = yield* source.open(target.url, target.kind);

    if (target.kind === "manifest")
      return { kind: "manifest" as const, lines: yield* manifest(response, "variant") };

    const bytes = yield* readBounded(response.body, SEGMENT_BYTES);

    const content = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

    if (content.length === 0 || content.includes("#EXTM3U")) return yield* invalid();

    return { kind: "segment" as const, payload: { contentType: response.contentType, bytes } };
  }, Effect.scoped);

  const children = yield* Cache.makeWith(fetch, {
    capacity: 16,
    timeToLive: (exit) =>
      Exit.isFailure(exit)
        ? Duration.zero
        : exit.value.kind === "manifest"
          ? "1 second"
          : "20 seconds",
  });

  return {
    root: (stationId, url, response, ticket) =>
      manifest(response, "root").pipe(
        Effect.flatMap((lines) => render(lines, stationId, url, ticket)),
      ),
    child: Effect.fnUntraced(function* (stationId, url, id, ticket) {
      const target = yield* Cache.getSuccess(locations, id);

      if (
        Option.isNone(target) ||
        target.value.stationId !== stationId ||
        target.value.stationUrl !== url
      ) {
        return yield* gone();
      }

      // A player may keep polling one variant long after it read the master playlist.
      yield* Cache.set(locations, id, target.value);
      const child = yield* Cache.get(children, id);

      // Keep recent segments up to the size of one maximum-length segment.
      let remaining = SEGMENT_BYTES;

      for (const [key, cached] of Array.from(yield* Cache.entries(children)).toReversed()) {
        if (cached.kind !== "segment") continue;

        remaining -= cached.payload.bytes.byteLength;

        if (remaining < 0) yield* Cache.invalidate(children, key);
      }

      return child.kind === "segment"
        ? child.payload
        : yield* render(child.lines, stationId, url, ticket);
    }),
  } satisfies Station;
});

/** Each HLS listener keeps its station's cache alive between HTTP requests. */
export const make = Effect.gen(function* () {
  const stations = yield* RcMap.make({ lookup: (_stationId: string) => makeStation });

  return {
    hold: (stationId: string): Effect.Effect<void, never, Scope.Scope> =>
      Effect.asVoid(RcMap.get(stations, stationId)),
    root: (...args: Parameters<Station["root"]>) =>
      Effect.flatMap(RcMap.get(stations, args[0]), (station) => station.root(...args)),
    child: (...args: Parameters<Station["child"]>) =>
      Effect.flatMap(RcMap.get(stations, args[0]), (station) => station.child(...args)),
  };
});
