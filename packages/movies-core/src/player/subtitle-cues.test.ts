import { createServer } from "node:http";
import type { Server } from "node:http";

import { Schema } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { drawnSubtitleUrl, loadCues } from "./subtitle-cues";

const url = "http://lar.test/media/subtitles/file1/e3.vtt";

const track = {
  id: "e3",
  source: "embedded",
  codec: "subrip",
  kind: "text",
  language: "eng",
  forced: false,
  hearingImpaired: false,
  default: false,
} as const;

const image = { ...track, id: "e4", codec: "hdmv_pgs_subtitle", kind: "bitmap" } as const;

const playback = { stream: { subtitles: [{ ...track, url }, image] } };

describe("drawnSubtitleUrl", () => {
  it("names the text track the app draws", () => {
    expect(drawnSubtitleUrl({ playback, subtitleId: "e3", subtitleDelivery: "overlay" })).toBe(url);
  });

  it.each([
    { playback, subtitleId: null, subtitleDelivery: "off" },
    { playback, subtitleId: "e4", subtitleDelivery: "burn" },
    { playback, subtitleId: "e3", subtitleDelivery: "native" },
    { playback: null, subtitleId: "e3", subtitleDelivery: "overlay" },
  ] as const)("is null when the app draws none: $subtitleDelivery", (snapshot) => {
    expect(drawnSubtitleUrl(snapshot)).toBeNull();
  });

  it.each(["e3", "e4"])("is null while the stream still has %s in its picture", (inPicture) => {
    const burned = { stream: { ...playback.stream, burnedInSubtitle: inPicture } };

    expect(
      drawnSubtitleUrl({ playback: burned, subtitleId: "e3", subtitleDelivery: "overlay" }),
    ).toBeNull();
  });
});

describe("loadCues", () => {
  let server: Server;
  let base = "";

  beforeAll(async () => {
    server = createServer((request, response) => {
      response.writeHead(request.url === "/e3.vtt" ? 200 : 404);
      response.end("WEBVTT\n\n00:01.000 --> 00:02.000\nHello\n");
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });

    const { port } = Schema.decodeUnknownSync(Schema.Struct({ port: Schema.Int }))(
      server.address(),
    );

    base = `http://127.0.0.1:${String(port)}`;
  });

  afterAll(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  );

  it("reads a track's cues", async () => {
    const cues = await loadCues(`${base}/e3.vtt`, new AbortController().signal);

    expect(cues).toStrictEqual([{ start: 1, end: 2, lines: [[{ text: "Hello", italic: false }]] }]);
  });

  it("has none for a track the server refuses, or one no longer wanted", async () => {
    const stopped = new AbortController();

    stopped.abort();

    expect(await loadCues(`${base}/gone.vtt`, new AbortController().signal)).toStrictEqual([]);
    expect(await loadCues(`${base}/e3.vtt`, stopped.signal)).toStrictEqual([]);
  });
});
