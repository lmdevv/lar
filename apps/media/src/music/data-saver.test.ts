import type { ResolvedTrack } from "@lar-media/contracts/models/music";
import { describe, expect, it } from "vitest";

import { copiesOpus, opusBitrate, sourceRate } from "./data-saver.ts";

const MINUTE = 60_000;

const song = (track: {
  readonly path: string;
  readonly codec: string;
  readonly fileKbps: number;
  readonly bitrate: number | null;
  readonly durationMs?: number;
}): ResolvedTrack => ({
  trackId: "track",
  libraryId: "library",
  path: track.path,
  roots: ["/music"],
  size: (track.fileKbps * MINUTE) / 8,
  mtimeMs: 1,
  durationMs: track.durationMs ?? MINUTE,
  codec: track.codec,
  bitrate: track.bitrate,
});

describe("what data saver sends for a song", () => {
  it("encodes under what the file averages when its named bitrate is higher", () => {
    const vorbis = song({
      path: "/music/a.ogg",
      codec: "vorbis",
      fileKbps: 58,
      bitrate: 64_000,
    });

    expect(opusBitrate(sourceRate(vorbis))).toBeLessThan(58_000);
  });

  it("encodes at the full rate a large MP3 whose stored bitrate is its silent last frame's", () => {
    const quietEnd = song({
      path: "/music/a.mp3",
      codec: "mp3",
      fileKbps: 250,
      bitrate: 32_000,
    });

    expect(opusBitrate(sourceRate(quietEnd))).toBe(96_000);
  });

  it("copies small Opus whose artwork makes the file large", () => {
    const covered = song({
      path: "/music/a.opus",
      codec: "opus",
      fileKbps: 300,
      bitrate: 96_000,
    });

    expect(copiesOpus(covered.codec, sourceRate(covered))).toBe(true);
  });

  it("encodes a song the scan read neither a length nor a bitrate for at the full rate", () => {
    const unknown = song({
      path: "/music/a.mp3",
      codec: "mp3",
      fileKbps: 64,
      bitrate: null,
      durationMs: 0,
    });

    expect(opusBitrate(sourceRate(unknown))).toBe(96_000);
  });
});
