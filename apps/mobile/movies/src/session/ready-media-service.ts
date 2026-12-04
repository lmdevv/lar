import { once } from "node:events";
import { createServer } from "node:http";
import type { ServerResponse } from "node:http";

import { DownloadReady } from "@lar-media/contracts/media-playback";
import { Predicate, Schema } from "effect";

const encodeReady = Schema.encodeSync(Schema.fromJsonString(DownloadReady));

/** Bytes written per write of a video response. */
const WRITE_BYTES = 64 * 1024;

/** One request for the video, and what its response carried. */
interface VideoRequest {
  readonly method: string;
  /** The ticket in the request's URL. */
  readonly ticket: string | null;
  readonly range: string | null;
  readonly ifRange: string | null;
  readonly status: number;
  /** The body bytes written so far. */
  bytes: number;
  /** How the response ended: `whole`, `cut` when the client hung up first, or null while open. */
  ended: "whole" | "cut" | null;
}

/**
 * A media service on this computer, at `url`, that answers every download as ready and serves its
 * video at `/video.mp4` the way the real one serves a file: a strong ETag, `Accept-Ranges`, a
 * single byte range per request honoured only while `If-Range` names the current ETag, and `HEAD`.
 */
export interface ReadyMediaService {
  readonly url: string;
  readonly close: () => void;
  /** Every request for the video, in order. */
  readonly requests: ReadonlyArray<VideoRequest>;
  /** Serves `video` from now, with a new ETag, as after the file changed on the server. */
  readonly serve: (video: Uint8Array) => void;
  /** Answers every range request with the whole file from now, as a server without ranges. */
  readonly ignoreRanges: () => void;
  /**
   * Stops every video response before byte `offset` of the file until `release`; resolves once a
   * response reaches it.
   */
  readonly holdAt: (offset: number) => Promise<void>;
  readonly release: () => void;
}

interface Hold {
  readonly offset: number;
  readonly reached: () => void;
  readonly released: Promise<void>;
  readonly release: () => void;
}

const RANGE = /^bytes=(?<from>\d+)-(?<to>\d*)$/u;

/** Starts a `ReadyMediaService` serving `video` on a free port. */
export const readyMediaService = async (
  video: Uint8Array = new Uint8Array(900_000),
): Promise<ReadyMediaService> => {
  const requests: Array<VideoRequest> = [];
  let file = { bytes: video, etag: '"v1"' };
  let version = 1;
  let ranges = true;
  let hold: Hold | null = null;
  let address = "";

  /** Writes bytes `at` through `to` of `bytes`, waiting at a hold, until done or the client goes. */
  const send = async (
    response: ServerResponse,
    bytes: Uint8Array,
    at: number,
    to: number,
    record: VideoRequest,
    closed: Promise<unknown>,
  ): Promise<void> => {
    if (at > to || response.destroyed) {
      response.end();

      return;
    }

    const held = hold;

    if (held !== null && at >= held.offset) {
      held.reached();
      await Promise.race([held.released, closed]);

      return send(response, bytes, at, to, record, closed);
    }

    const end = Math.min(to + 1, at + WRITE_BYTES, held === null ? Infinity : held.offset);
    const flushed = response.write(bytes.subarray(at, end));

    record.bytes += end - at;

    if (!flushed) await Promise.race([once(response, "drain"), closed]);

    return send(response, bytes, end, to, record, closed);
  };

  const server = createServer((request, response) => {
    request.resume();
    const url = new URL(request.url ?? "/", "http://media.test");

    if (url.pathname === "/api/downloads/prepare") {
      request.on("end", () => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          encodeReady(
            DownloadReady.make({
              mode: "remux",
              url: `${address}/video.mp4?ticket=${String(Date.now())}`,
              sizeBytes: file.bytes.length,
              container: "mp4",
              durationSeconds: 600,
              video: { codec: "h264", width: 1280, height: 720, dynamicRange: "sdr" },
              subtitles: [],
              expiresAt: Date.now() + 3_600_000,
            }),
          ),
        );
      });

      return;
    }

    const { bytes, etag } = file;
    const range = request.headers.range ?? null;
    const ifRangeHeader = request.headers["if-range"];
    const ifRange = Predicate.isString(ifRangeHeader) ? ifRangeHeader : null;
    const asked = RANGE.exec(range ?? "")?.groups;
    const from = Number(asked?.["from"] ?? 0);

    const to =
      asked?.["to"] === undefined || asked["to"] === "" ? bytes.length - 1 : Number(asked["to"]);

    const partial =
      ranges &&
      asked !== undefined &&
      (ifRange === null || ifRange === etag) &&
      from < bytes.length;

    const last = Math.min(to, bytes.length - 1);

    const record: VideoRequest = {
      method: request.method ?? "GET",
      ticket: url.searchParams.get("ticket"),
      range,
      ifRange,
      status: partial ? 206 : 200,
      bytes: 0,
      ended: null,
    };

    response.on("close", () => {
      record.ended = response.writableFinished ? "whole" : "cut";
    });

    if (partial) {
      response.setHeader(
        "content-range",
        `bytes ${String(from)}-${String(last)}/${String(bytes.length)}`,
      );
    }

    requests.push(record);
    response.writeHead(record.status, {
      "accept-ranges": "bytes",
      etag,
      "content-type": "video/mp4",
      "content-length": String(partial ? last - from + 1 : bytes.length),
    });

    if (request.method === "HEAD") {
      response.end();

      return;
    }

    void send(
      response,
      bytes,
      partial ? from : 0,
      partial ? last : bytes.length - 1,
      record,
      once(response, "close"),
    );
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const bound = server.address();

  if (bound === null || Predicate.isString(bound)) throw new Error("The server is not on TCP");
  address = `http://127.0.0.1:${String(bound.port)}`;

  return {
    url: address,
    close: () => {
      hold?.release();
      hold = null;
      server.closeAllConnections();
      server.close();
    },
    requests,
    serve: (next) => {
      version += 1;
      file = { bytes: next, etag: `"v${String(version)}"` };
    },
    ignoreRanges: () => {
      ranges = false;
    },
    holdAt: (offset) =>
      new Promise((reached) => {
        const { promise, resolve } = Promise.withResolvers<void>();

        hold = { offset, reached: () => reached(), released: promise, release: resolve };
      }),
    release: () => {
      hold?.release();
      hold = null;
    },
  };
};
