import { MediaFileId } from "@lar-media/contracts/ids";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, layer } from "@effect/vitest";
import { Effect, FileSystem, Layer, Option, Path, Schema } from "effect";

import { probeFile } from "../media/media-probe.ts";
import * as MediaTools from "../media/media-tools.ts";
import { ffmpegAvailable } from "../testing/fixture-library.ts";
import { testConfigLayer } from "../testing/test-config.ts";
import {
  type RawSubtitlePacket,
  alignCuesToIntervals,
  bitmapPacketsToIntervals,
  extractReferenceIntervals,
} from "./reference-align.ts";
import type { WebVttCue } from "./webvtt.ts";

const hasFfmpeg = await ffmpegAvailable();

const makePgsSegment = (ptsMs: number, segmentType: number, payload: Uint8Array): Uint8Array => {
  const buf = Buffer.alloc(13 + payload.length);
  buf[0] = 0x50;
  buf[1] = 0x47;
  buf.writeUInt32BE(Math.round(ptsMs * 90), 2);
  buf.writeUInt32BE(0, 6);
  buf[10] = segmentType;
  buf.writeUInt16BE(payload.length, 11);
  buf.set(payload, 13);

  return buf;
};

const makePgsShowDisplaySet = (ptsMs: number, compositionNumber: number): Uint8Array => {
  const pcs = Buffer.alloc(19);
  pcs.writeUInt16BE(1920, 0);
  pcs.writeUInt16BE(1080, 2);
  pcs[4] = 0x10;
  pcs.writeUInt16BE(compositionNumber, 5);
  pcs[7] = 0x80;
  pcs[8] = 0;
  pcs[9] = 0;
  pcs[10] = 1;
  pcs.writeUInt16BE(0, 11);
  pcs[13] = 0;
  pcs[14] = 0;
  pcs.writeUInt16BE(100, 15);
  pcs.writeUInt16BE(900, 17);

  const wds = Buffer.alloc(10);
  wds[0] = 1;
  wds[1] = 0;
  wds.writeUInt16BE(100, 2);
  wds.writeUInt16BE(900, 4);
  wds.writeUInt16BE(64, 6);
  wds.writeUInt16BE(16, 8);

  const pds = Uint8Array.from([0, 0, 0, 16, 128, 128, 0, 1, 235, 128, 128, 255]);

  // 16 rows of 64 pixels of palette entry 1 (0x00 0xC0 0x40 0x01) + end-of-line (0x00 0x00).
  const rle = Buffer.alloc(16 * 6);

  for (let y = 0; y < 16; y += 1) {
    rle[y * 6] = 0x00;
    rle[y * 6 + 1] = 0xc0;
    rle[y * 6 + 2] = 0x40;
    rle[y * 6 + 3] = 0x01;
    rle[y * 6 + 4] = 0x00;
    rle[y * 6 + 5] = 0x00;
  }

  const objDataLen = 4 + rle.length;
  const ods = Buffer.alloc(7 + objDataLen);
  ods.writeUInt16BE(0, 0);
  ods[2] = 0;
  ods[3] = 0xc0;
  ods[4] = (objDataLen >> 16) & 0xff;
  ods[5] = (objDataLen >> 8) & 0xff;
  ods[6] = objDataLen & 0xff;
  ods.writeUInt16BE(64, 7);
  ods.writeUInt16BE(16, 9);
  ods.set(rle, 11);

  return Buffer.concat([
    makePgsSegment(ptsMs, 0x16, pcs),
    makePgsSegment(ptsMs, 0x17, wds),
    makePgsSegment(ptsMs, 0x14, pds),
    makePgsSegment(ptsMs, 0x15, ods),
    makePgsSegment(ptsMs, 0x80, new Uint8Array(0)),
  ]);
};

const makePgsClearDisplaySet = (ptsMs: number, compositionNumber: number): Uint8Array => {
  const pcs = Buffer.alloc(11);
  pcs.writeUInt16BE(1920, 0);
  pcs.writeUInt16BE(1080, 2);
  pcs[4] = 0x10;
  pcs.writeUInt16BE(compositionNumber, 5);
  pcs[7] = 0x00;
  pcs[8] = 0;
  pcs[9] = 0;
  pcs[10] = 0;

  return Buffer.concat([
    makePgsSegment(ptsMs, 0x16, pcs),
    makePgsSegment(ptsMs, 0x80, new Uint8Array(0)),
  ]);
};

describe.skipIf(!hasFfmpeg)("ReferenceAlign real ffmpeg PGS extraction", () => {
  layer(
    Layer.mergeAll(MediaTools.layer, NodeServices.layer).pipe(
      Layer.provideMerge(testConfigLayer({})),
      Layer.provideMerge(NodeServices.layer),
    ),
  )((it) => {
    it.effect(
      "extracts identical 3 PGS intervals from real ffmpeg-muxed .mkv and .m2ts files",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tools = yield* MediaTools.Service;
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "pgs-m2ts-" });

          const supBytes = Buffer.concat([
            makePgsShowDisplaySet(2000, 1),
            makePgsClearDisplaySet(4500, 2),
            makePgsShowDisplaySet(7000, 3),
            makePgsClearDisplaySet(9200, 4),
            makePgsShowDisplaySet(12_000, 5),
            makePgsClearDisplaySet(14_800, 6),
          ]);

          const supPath = path.join(dir, "sample.sup");
          const mkvPath = path.join(dir, "sample.mkv");
          const m2tsPath = path.join(dir, "sample.m2ts");

          yield* fs.writeFile(supPath, supBytes);

          yield* tools.ffmpeg([
            "-hide_banner",
            "-nostdin",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=c=black:s=320x240:d=16:r=24",
            "-f",
            "sup",
            "-i",
            supPath,
            "-map",
            "0:v",
            "-map",
            "1:s",
            "-c:v",
            "mpeg2video",
            "-c:s",
            "copy",
            "-y",
            mkvPath,
          ]);

          yield* tools.ffmpeg([
            "-hide_banner",
            "-nostdin",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=c=black:s=320x240:d=16:r=24",
            "-f",
            "sup",
            "-i",
            supPath,
            "-map",
            "0:v",
            "-map",
            "1:s",
            "-c:v",
            "mpeg2video",
            "-c:s",
            "copy",
            "-f",
            "mpegts",
            "-y",
            m2tsPath,
          ]);

          const mkvProbe = yield* probeFile(mkvPath);
          const m2tsProbe = yield* probeFile(m2tsPath);
          const fileId = yield* Schema.decodeEffect(MediaFileId)("file-pgs-test");

          const mkvIntervals = yield* extractReferenceIntervals({
            fileId,
            path: mkvPath,
            sizeBytes: 1,
            modifiedAtMs: 0,
            probe: mkvProbe,
            subtitles: [],
          });

          const m2tsIntervals = yield* extractReferenceIntervals({
            fileId,
            path: m2tsPath,
            sizeBytes: 1,
            modifiedAtMs: 0,
            probe: m2tsProbe,
            subtitles: [],
          });

          assert.isTrue(Option.isSome(mkvIntervals));
          assert.isTrue(Option.isSome(m2tsIntervals));

          if (Option.isSome(mkvIntervals) && Option.isSome(m2tsIntervals)) {
            assert.strictEqual(mkvIntervals.value.length, 3);
            assert.deepStrictEqual(m2tsIntervals.value, mkvIntervals.value);
            assert.deepStrictEqual(m2tsIntervals.value, [
              { startMs: 0, endMs: 2500 },
              { startMs: 5000, endMs: 7200 },
              { startMs: 10_000, endMs: 12_800 },
            ]);
          }
        }),
    );

    it.effect(
      "bounds UINT32_MAX duration_time packets from real ffmpeg MKV VobSub (-c:s dvdsub) and recovers -5000 ms offset",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tools = yield* MediaTools.Service;
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "vobsub-mkv-" });

          const supBytes = Buffer.concat([
            makePgsShowDisplaySet(2000, 1),
            makePgsClearDisplaySet(4500, 2),
            makePgsShowDisplaySet(7000, 3),
            makePgsClearDisplaySet(9500, 4),
            makePgsShowDisplaySet(12_000, 5),
            makePgsClearDisplaySet(14_500, 6),
          ]);

          const supPath = path.join(dir, "sample.sup");
          const mkvPath = path.join(dir, "vobsub.mkv");

          yield* fs.writeFile(supPath, supBytes);

          yield* tools.ffmpeg([
            "-hide_banner",
            "-nostdin",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=c=black:s=720x480:d=16:r=24",
            "-itsoffset",
            "2",
            "-f",
            "sup",
            "-i",
            supPath,
            "-map",
            "0:v",
            "-map",
            "1:s",
            "-c:v",
            "mpeg2video",
            "-c:s",
            "dvdsub",
            "-y",
            mkvPath,
          ]);

          const probe = yield* probeFile(mkvPath);
          const fileId = yield* Schema.decodeEffect(MediaFileId)("file-vobsub-test");

          const intervalsOpt = yield* extractReferenceIntervals({
            fileId,
            path: mkvPath,
            sizeBytes: 1,
            modifiedAtMs: 0,
            probe,
            subtitles: [],
          });

          assert.isTrue(Option.isSome(intervalsOpt));

          if (Option.isSome(intervalsOpt)) {
            assert.deepStrictEqual(intervalsOpt.value, [
              { startMs: 2000, endMs: 4500 },
              { startMs: 7000, endMs: 9500 },
              { startMs: 12_000, endMs: 14_500 },
            ]);

            const driftedCues: ReadonlyArray<WebVttCue> = [
              { id: null, startMs: 7000, endMs: 9500, settings: "", payload: "Cue 1" },
              { id: null, startMs: 12_000, endMs: 14_500, settings: "", payload: "Cue 2" },
              { id: null, startMs: 17_000, endMs: 19_500, settings: "", payload: "Cue 3" },
            ];

            const aligned = alignCuesToIntervals(driftedCues, intervalsOpt.value);
            assert.isTrue(aligned.aligned);
            assert.strictEqual(aligned.offsetMs, -5000);
          }
        }),
    );

    it.effect(
      "keeps 100-cue VobSub intervals bounded and recovers -5000 ms offset despite a single UINT32_MAX poison packet",
      () =>
        Effect.sync(() => {
          const packets: Array<RawSubtitlePacket> = [];
          const cues: Array<WebVttCue> = [];

          for (let i = 0; i < 100; i += 1) {
            const startSec = 2 + i * 5;
            packets.push({
              ptsSeconds: startSec,
              durationSeconds: i === 0 ? 4_294_967.295 : 2.5,
              sizeBytes: 66,
            });

            const driftedStartMs = startSec * 1000 + 5000;
            cues.push({
              id: null,
              startMs: driftedStartMs,
              endMs: driftedStartMs + 2500,
              settings: "",
              payload: `Line ${String(i + 1)}`,
            });
          }

          const intervals = bitmapPacketsToIntervals(packets, 0, "dvd_subtitle");
          assert.strictEqual(intervals.length, 100);
          assert.deepStrictEqual(intervals.slice(0, 3), [
            { startMs: 2000, endMs: 4500 },
            { startMs: 7000, endMs: 9500 },
            { startMs: 12_000, endMs: 14_500 },
          ]);

          const aligned = alignCuesToIntervals(cues, intervals);
          assert.isTrue(aligned.aligned);
          assert.strictEqual(aligned.offsetMs, -5000);
          assert.strictEqual(aligned.cues[0]?.startMs, 2000);
        }),
    );
  });
});
