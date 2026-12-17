import { assert, describe, it } from "@effect/vitest";
import { Result, Schema } from "effect";

import {
  advance,
  Attribution,
  attribute,
  Diagnosis,
  fresh,
  type LogOwners,
  NVENC_ENCODE_ROWS,
  NVENC_SESSION_EXHAUSTED,
  Recovery,
  type RecoveryState,
} from "./transcode-recovery.ts";
import {
  assemble,
  candidateKeys,
  type CapabilitySnapshot,
  Purpose,
  rowOf,
  type VideoPipeline,
} from "./video-pipeline.ts";
import {
  capabilityKey,
  type GpuDomain,
  hdrTarget,
  ImplId,
  Op,
  type OutputTarget,
  type Row,
  sdrTarget,
  type SourceVideo,
} from "./video-ops.ts";
import { renderVideo } from "./video-render.ts";
import { colourOf, HDR10, SDR_BT709 } from "../testing/colours.ts";

const HDR: SourceVideo = {
  codec: "hevc",
  pixelFormat: "yuv420p10le",
  depth: 10,
  colour: HDR10,
  scan: "progressive",
  width: 1920,
  height: 1080,
};

const row = (id: string): Row => {
  const found = rowOf(ImplId(id));

  if (found === undefined) throw new Error(`no row ${id}`);

  return found;
};

const everything = (
  domain: GpuDomain,
  source: SourceVideo,
  targets: ReadonlyArray<OutputTarget> = [sdrTarget("h264")],
): CapabilitySnapshot => {
  const bound = {
    domains: [{ domain, device: domain === "nvenc" ? "0" : "/dev/dri/renderD128" }],
    verified: new Set<never>(),
    excluded: new Set<never>(),
  };

  const keys = candidateKeys(
    source,
    {
      targets,
      frameRate: undefined,
      bounds: { width: 1920, height: 1080 },
      cpuEncodeBounds: { width: 1920, height: 1080 },
      maxBitrate: undefined,
      burn: undefined,
    },
    bound,
  );

  return { ...bound, verified: new Set(keys.keys()) };
};

const chain = (
  domain: GpuDomain,
  rows: ReadonlyArray<readonly [Op, string]>,
  source: SourceVideo = HDR,
  targets?: ReadonlyArray<OutputTarget>,
): VideoPipeline => {
  const built = assemble(
    source,
    rows.map(([op, id]) => [op, row(id)] as const),
    everything(domain, source, targets),
    Purpose.Run(),
  );

  if (Result.isFailure(built)) throw new Error(JSON.stringify(built.failure));

  return built.success;
};

/** Which step owns each name in a log of `pipeline`'s runs, as the renderer lays a run out. */
const ownersOf = (pipeline: VideoPipeline): LogOwners =>
  renderVideo(pipeline, {
    input: 0,
    stream: 0,
    trimPicture: undefined,
    trimSubtitle: undefined,
    files: {},
  }).owners;

/**
 * decode.qsv (VA-API's decoder, mapped into Quick Sync by Parsed_hwmap_0 and Parsed_format_1),
 * scale.qsv and tonemap.qsv fused into Parsed_vpp_qsv_2, then tonemap.qsv's BT.709 tags and the
 * removal of the HDR metadata (Parsed_setparams_3, Parsed_sidedata_4, Parsed_sidedata_5), and
 * encode.qsv.h264.
 */
const QSV_CHAIN = chain("qsv", [
  [Op.Decode({ codec: "hevc" }), "decode.qsv"],
  [Op.Scale({ width: 1280, height: 720, depth: 10 }), "scale.qsv"],
  [Op.ToneMap(), "tonemap.qsv"],
  [
    Op.Encode({ target: sdrTarget("h264"), bitrate: 8_000_000, level: undefined }),
    "encode.qsv.h264",
  ],
]);

const QSV_OWNERS = ownersOf(QSV_CHAIN);

/**
 * decode.vaapi, scale.vaapi (Parsed_scale_vaapi_0), tonemap.vaapi (its dynamic metadata removed by
 * Parsed_sidedata_1 and 2, then Parsed_tonemap_vaapi_3), and encode.vaapi.h264.
 */
const VAAPI_CHAIN = chain("vaapi", [
  [Op.Decode({ codec: "hevc" }), "decode.vaapi"],
  [Op.Scale({ width: 1280, height: 720, depth: 10 }), "scale.vaapi"],
  [Op.ToneMap(), "tonemap.vaapi"],
  [
    Op.Encode({ target: sdrTarget("h264"), bitrate: 8_000_000, level: undefined }),
    "encode.vaapi.h264",
  ],
]);

const VAAPI_OWNERS = ownersOf(VAAPI_CHAIN);

/** decode.vaapi of 8-bit H.264, scale.vaapi (Parsed_scale_vaapi_0), and encode.vaapi.h264. */
const VAAPI_H264_CHAIN = chain(
  "vaapi",
  [
    [Op.Decode({ codec: "h264" }), "decode.vaapi"],
    [Op.Scale({ width: 1280, height: 720, depth: 8 }), "scale.vaapi"],
    [
      Op.Encode({ target: sdrTarget("h264"), bitrate: 8_000_000, level: undefined }),
      "encode.vaapi.h264",
    ],
  ],
  { ...HDR, codec: "h264", pixelFormat: "yuv420p", depth: 8, colour: SDR_BT709 },
);

/**
 * decode.cpu, the move to VA-API (Parsed_format_0, Parsed_hwupload_1), scale.vaapi
 * (Parsed_scale_vaapi_2), and encode.vaapi.h264.
 */
const UPLOAD_CHAIN = chain(
  "vaapi",
  [
    [Op.Decode({ codec: "hevc" }), "decode.cpu"],
    [Op.Scale({ width: 1280, height: 720, depth: 8 }), "scale.vaapi"],
    [
      Op.Encode({ target: sdrTarget("h264"), bitrate: 8_000_000, level: undefined }),
      "encode.vaapi.h264",
    ],
  ],
  { ...HDR, colour: SDR_BT709 },
);

const UPLOAD_OWNERS = ownersOf(UPLOAD_CHAIN);

const failed = (
  stderrTail: string,
  exitCode: number | null = 234,
  signal: string | null = null,
) => ({
  exitCode,
  signal,
  stderrTail,
});

const suspects = (attribution: Attribution): ReadonlyArray<number> | string =>
  Attribution.$match(attribution, {
    NotVideo: ({ reason }) => reason,
    Video: ({ suspects: steps }) => steps,
  });

/**
 * Heads of standard error captured on the Arc A380 with ffmpeg 9.0.2; filter instances are named
 * as the renderer names them in the chain each is read with.
 */
const HEADS = {
  /** VA-API's decoder refusing 10-bit H.264 for Quick Sync, and the map it feeds. */
  mappedDecoder: [
    "[h264 @ 0x55e379556700] Failed setup for format vaapi: hwaccel initialisation returned error.",
    "[AVHWFramesContext @ 0x7cf7a4007340] Unsupported pixel format",
    "[Parsed_hwmap_0 @ 0x7cf7a4004a40] Failed to create frame context for reverse mapping: -38.",
    "[Parsed_hwmap_0 @ 0x7cf7a4004a40] Failed to configure output pad on Parsed_hwmap_0",
    "[vf#0:0 @ 0x55e3794f73c0] Error reinitializing filters!",
  ],
  vaapiDecoder: [
    "[h264 @ 0x63531be9ce00] Failed setup for format vaapi: hwaccel initialisation returned error.",
    "Impossible to convert between the formats supported by the filter 'graph -1 input from stream 0:0' and the filter 'auto_scale_0'",
  ],
  toneMap: [
    "[Parsed_tonemap_vaapi_3 @ 0x7398f8005480] No mastering display data from input",
    "[vf#0:0 @ 0x566ff4ef0680] Error while filtering: Invalid argument",
    "[vost#0:0/h264_vaapi @ 0x566ff4ef6cc0] [enc:h264_vaapi @ 0x566ff4e6c380] Could not open encoder before EOF",
  ],
  fused: [
    "[Parsed_vpp_qsv_2 @ 0x586af22e5ac0] Invalid color_matrix.",
    "[AVFilterGraph @ 0x586af23d82c0] Error initializing filters",
  ],
  download: [
    "[hwdownload @ 0x7fd938003f00] Invalid output format nv12 for hwframe download.",
    "[Parsed_hwupload_1 @ 0x7fd938003e00] Failed to configure output pad on Parsed_hwupload_1",
  ],
  encoder: [
    "[h264_vaapi @ 0x55ad7c077300] No usable encoding profile found.",
    "[vost#0:0/h264_vaapi @ 0x55ad7c07dac0] [enc:h264_vaapi @ 0x55ad7bff5f00] Error while opening encoder - maybe incorrect parameters such as bit_rate, rate, width or height.",
  ],
  device: [
    "[VAAPI @ 0x5a4228175300] No VA display found for device <path>.",
    "Device creation failed: -22.",
    "Failed to set value 'qsv=hw,child_device=<path>' for option 'init_hw_device': Invalid argument",
  ],
  audio: [
    "[aac_adtstoasc @ 0x5f1fe8636cc0] Codec 'ac3' (86019) is not supported by the bitstream filter 'aac_adtstoasc'. Supported codecs are: aac (86018) ",
    "[aost#0:1/copy @ 0x5f1fe88a2d80] Error initializing bitstream filter: aac_adtstoasc",
  ],
  mux: [
    "[hls @ 0x6477b151ffc0] Failed to open segment 'init.mp4'",
    "[out#0/hls @ 0x6477b151fec0] Could not write header (incorrect codec parameters ?): No such file or directory",
  ],
  input: [
    "[in#0 @ 0x56b3de574080] Error opening input: No such file or directory",
    "Error opening input file <path>.",
  ],
  disk: ["[hls @ 0x6477b151ffc0] Failed to write segment: No space left on device"],
  /** What ffmpeg writes after a stream's own failure, whatever failed. */
  aftermath: [
    "[vf#0:0 @ 0x566ff4ef0680] Task finished with error code: -22 (Invalid argument)",
    "[aost#0:1/aac @ 0x566ff4ef7cc0] Terminating thread with return code -32 (Broken pipe)",
    "[out#0/hls @ 0x566ff4ef5ec0] Nothing was written into output file, because at least one of its streams received no packets.",
    "Conversion failed!",
  ],
} as const;

/** A decode error H.264 recovers from, logged as the run goes on. */
const RECOVERED_DECODE = "[h264 @ 0x5d1c2a0] error while decoding MB 45 30, bytestream -7";

/** Lines that say a part other than the video failed, each a failure of its own. */
const NOT_VIDEO = [
  ["disk", "[out#0/hls @ 0x6477b151fec0] Error writing trailer: No space left on device"],
  ["disk", "[hls @ 0x6477b151ffc0] Failed to write segment: Disk quota exceeded"],
  ["mux", "[hls @ 0x6477b151ffc0] Failed to open segment 'f3.m4s'"],
  ["input", "[in#0/matroska,webm @ 0x56b3de574080] Error during demuxing: Input/output error"],
  ["audio", "[aost#0:1/aac @ 0x5f1fe88a2d80] Error while opening encoder"],
  ["stopped", "Exiting normally, received signal 15."],
] as const;

/** Warnings about parts other than the video that a run goes on past, captured as ffmpeg writes them. */
const RECOVERED = [
  "[aist#0:1/ac3 @ 0x5f1fe88a2d80] [dec:ac3 @ 0x5f1fe8636cc0] Error submitting packet to decoder: Invalid data found when processing input",
  "[mpegts @ 0x5f2c3a0c] Packet corrupt (stream = 1, dts = 1234567).",
  RECOVERED_DECODE,
] as const;

/** Heads of a video failure, and the steps of `QSV_CHAIN` each names. */
const VIDEO_FAILURES = {
  fused: [1, 2],
  encoder: [3],
  mappedDecoder: [0],
  device: [0, 1, 2, 3],
} as const;

describe("attribute", () => {
  it("names the decoder, a filter, a fused filter's steps, and the encoder", () => {
    const qsvDecode = chain(
      "qsv",
      [
        [Op.Decode({ codec: "hevc" }), "decode.qsv"],
        [Op.Scale({ width: 1280, height: 720, depth: 8 }), "scale.qsv"],
        [
          Op.Encode({ target: sdrTarget("h264"), bitrate: 8_000_000, level: undefined }),
          "encode.qsv.h264",
        ],
      ],
      { ...HDR, colour: SDR_BT709 },
    );

    assert.deepStrictEqual(
      suspects(
        attribute(
          qsvDecode,
          ownersOf(qsvDecode),
          failed([...HEADS.mappedDecoder, ...HEADS.aftermath].join("\n"), 218),
        ),
      ),
      [0],
    );
    assert.deepStrictEqual(
      suspects(
        attribute(
          VAAPI_H264_CHAIN,
          ownersOf(VAAPI_H264_CHAIN),
          failed(HEADS.vaapiDecoder.join("\n"), 218),
        ),
      ),
      [0],
    );
    assert.deepStrictEqual(
      suspects(attribute(VAAPI_CHAIN, VAAPI_OWNERS, failed(HEADS.toneMap.join("\n")))),
      [2],
    );
    assert.deepStrictEqual(
      suspects(attribute(QSV_CHAIN, QSV_OWNERS, failed(HEADS.fused.join("\n")))),
      [1, 2],
    );
    assert.deepStrictEqual(
      suspects(attribute(VAAPI_CHAIN, VAAPI_OWNERS, failed(HEADS.encoder.join("\n"), 218))),
      [3],
    );
  });

  it("names the step of the line that ended the run, past earlier lines naming parts the run does not have", () => {
    assert.deepStrictEqual(
      suspects(
        attribute(
          VAAPI_CHAIN,
          VAAPI_OWNERS,
          failed(["[Parsed_vpp_qsv_7 @ 0x1] Not this run's.", ...HEADS.toneMap].join("\n")),
        ),
      ),
      [2],
    );
    assert.strictEqual(
      suspects(
        attribute(VAAPI_CHAIN, VAAPI_OWNERS, failed("[Parsed_aresample_1 @ 0x1] Invalid argument")),
      ),
      "audio",
    );
    assert.deepStrictEqual(
      suspects(attribute(UPLOAD_CHAIN, UPLOAD_OWNERS, failed(HEADS.download.join("\n")))),
      [1],
    );
  });

  it("suspects every step on the device when the device would not open", () => {
    assert.deepStrictEqual(
      suspects(attribute(QSV_CHAIN, QSV_OWNERS, failed(HEADS.device.join("\n")))),
      [0, 1, 2, 3],
    );
  });

  it("attributes CUDA, cuvid, and nvenc device tags to every GPU step, and NVENC session errors to the encoder", () => {
    const nvencSdr = chain(
      "nvenc",
      [
        [Op.Decode({ codec: "h264" }), "decode.nvenc"],
        [Op.Scale({ width: 1280, height: 720, depth: 8 }), "scale.nvenc"],
        [
          Op.Encode({ target: sdrTarget("h264"), bitrate: 8_000_000, level: undefined }),
          "encode.nvenc.h264",
        ],
      ],
      { ...HDR, codec: "h264", pixelFormat: "yuv420p", depth: 8, colour: SDR_BT709 },
    );

    const nvencOwners = ownersOf(nvencSdr);

    for (const line of [
      "[CUDA @ 0x6040537c4dc0] cu->cuDeviceGet(&hwctx->internal->cuda_device, device_idx) failed -> CUDA_ERROR_INVALID_DEVICE: invalid device ordinal",
      "[cuda @ 0x6040537c4dc0] Cannot load libcuda.so.1",
      "[cuvid @ 0x6040537c4dc0] Cannot load libnvcuvid.so.1",
      "[CUVID @ 0x6040537c4dc0] Failed to create decoder",
      "[nvenc @ 0x6040537c4dc0] Cannot load libnvidia-encode.so.1",
      "[NVENC @ 0x6040537c4dc0] Failed to load nvenc library",
    ]) {
      assert.deepStrictEqual(
        attribute(nvencSdr, nvencOwners, failed(line)),
        Attribution.Video({ named: true, suspects: [0, 1, 2] }),
        line,
      );
    }

    for (const line of [
      "[h264_nvenc @ 0x55ad7c077300] OpenEncodeSessionEx failed: out of memory (10): (no details)",
      "[h264_nvenc @ 0x55ad7c077300] OpenEncodeSessionEx failed: incompatible client key (21): (no details)",
    ]) {
      assert.isTrue(NVENC_SESSION_EXHAUSTED.test(line), line);
      assert.deepStrictEqual(
        attribute(
          nvencSdr,
          nvencOwners,
          failed(
            [
              line,
              "[vost#0:0/h264_nvenc @ 0x55ad7c07dac0] [enc:h264_nvenc @ 0x55ad7bff5f00] Error while opening encoder - maybe incorrect parameters such as bit_rate, rate, width or height.",
              ...HEADS.aftermath,
            ].join("\n"),
          ),
        ),
        Attribution.Video({ named: true, suspects: [2] }),
        line,
      );
    }

    assert.isFalse(NVENC_SESSION_EXHAUSTED.test("[libx264 @ 0x1] out of memory"));
    assert.isTrue(NVENC_SESSION_EXHAUSTED.test("[hevc_nvenc @ 0x1] incompatible client key"));
    assert.deepStrictEqual(
      attribute(nvencSdr, nvencOwners, failed("[av1_nvenc @ 0x1] Unknown error")),
      Attribution.Video({ named: true, suspects: [0, 1, 2] }),
    );
  });

  it("debits no video capability for audio, the muxer, the input, the disk, a stop, or a run that never started", () => {
    assert.strictEqual(
      suspects(attribute(QSV_CHAIN, QSV_OWNERS, failed(HEADS.audio.join("\n")))),
      "audio",
    );
    assert.strictEqual(
      suspects(attribute(QSV_CHAIN, QSV_OWNERS, failed(HEADS.mux.join("\n"), 254))),
      "mux",
    );
    assert.strictEqual(
      suspects(attribute(QSV_CHAIN, QSV_OWNERS, failed(HEADS.input.join("\n"), 254))),
      "input",
    );
    assert.strictEqual(
      suspects(attribute(QSV_CHAIN, QSV_OWNERS, failed(HEADS.disk.join("\n"), 1))),
      "disk",
    );
    assert.strictEqual(
      suspects(attribute(QSV_CHAIN, QSV_OWNERS, failed("", null, "SIGKILL"))),
      "stopped",
    );
    assert.strictEqual(suspects(attribute(QSV_CHAIN, QSV_OWNERS, failed("", null, null))), "spawn");
  });

  it("classifies by the line that ended the run, past warnings the run went on past", () => {
    // A decode error the run recovered from, then the muxer meets a full disk.
    assert.deepStrictEqual(
      attribute(QSV_CHAIN, QSV_OWNERS, failed([RECOVERED_DECODE, HEADS.disk[0]].join("\n"), 1)),
      Attribution.NotVideo({ reason: "disk" }),
    );

    // An audio packet the run dropped, then the encoder fails: the encoder is named.
    assert.deepStrictEqual(
      attribute(
        QSV_CHAIN,
        QSV_OWNERS,
        failed(
          [
            RECOVERED[0],
            "[h264_qsv @ 0x5d1c2a0] Error during encoding: device failed (-17)",
            "[vost#0:0/h264_qsv @ 0x5d1c3b0] [enc:h264_qsv @ 0x5d1c2a0] Error submitting video frame to the encoder",
            ...HEADS.aftermath,
          ].join("\n"),
        ),
      ),
      Attribution.Video({ named: true, suspects: [3] }),
    );

    // A corrupt container packet the demuxer skipped, then the fused vpp_qsv fails.
    assert.deepStrictEqual(
      suspects(attribute(QSV_CHAIN, QSV_OWNERS, failed([RECOVERED[1], ...HEADS.fused].join("\n")))),
      [1, 2],
    );

    for (const [reason, line] of NOT_VIDEO) {
      assert.strictEqual(
        suspects(attribute(QSV_CHAIN, QSV_OWNERS, failed([...HEADS.fused, line].join("\n")))),
        reason,
        line,
      );
    }
  });

  it("reads past what ffmpeg writes after any failure to the part that failed", () => {
    assert.deepStrictEqual(
      suspects(
        attribute(
          VAAPI_CHAIN,
          VAAPI_OWNERS,
          failed([...HEADS.encoder, ...HEADS.aftermath].join("\n"), 218),
        ),
      ),
      [3],
    );
    assert.deepStrictEqual(
      suspects(
        attribute(QSV_CHAIN, QSV_OWNERS, failed([...HEADS.fused, ...HEADS.aftermath].join("\n"))),
      ),
      [1, 2],
    );
  });

  it.prop(
    "never suspects a video step when the run ended on a line that says another part failed",
    {
      before: Schema.Array(
        Schema.Literals(["fused", "encoder", "mappedDecoder", "device", "aftermath"]),
      ),
      aftermath: Schema.Boolean,
      cause: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: NOT_VIDEO.length - 1 })),
    },
    ({ before, aftermath, cause }) => {
      const [reason, line] = NOT_VIDEO[cause] ?? NOT_VIDEO[0];

      const tail = [
        ...before.flatMap((name) => HEADS[name]),
        line,
        ...(aftermath ? HEADS.aftermath : []),
      ].join("\n");

      assert.deepStrictEqual(
        attribute(QSV_CHAIN, QSV_OWNERS, failed(tail)),
        Attribution.NotVideo({ reason }),
      );
    },
  );

  it.prop(
    "names the video part that ended the run, whatever warnings came before it",
    {
      warnings: Schema.Array(
        Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: RECOVERED.length - 1 })),
      ),
      failure: Schema.Literals(["fused", "encoder", "mappedDecoder", "device"]),
      aftermath: Schema.Boolean,
    },
    ({ warnings, failure, aftermath }) => {
      const tail = [
        ...warnings.map((index) => RECOVERED[index] ?? RECOVERED_DECODE),
        ...HEADS[failure],
        ...(aftermath ? HEADS.aftermath : []),
      ].join("\n");

      assert.deepStrictEqual(
        attribute(QSV_CHAIN, QSV_OWNERS, failed(tail)),
        Attribution.Video({ named: true, suspects: [...VIDEO_FAILURES[failure]] }),
      );
    },
  );

  it("suspects every GPU step of a crash that named nothing", () => {
    assert.deepStrictEqual(
      attribute(UPLOAD_CHAIN, UPLOAD_OWNERS, failed("", null, "SIGSEGV")),
      Attribution.Video({ named: false, suspects: [1, 2, 3] }),
    );
  });

  it("names nothing for a last line naming a filter or codec the run does not have, rather than read an earlier line", () => {
    const unnamed = Attribution.Video({ named: false, suspects: [0, 1, 2, 3] });

    // The renderer names this chain's vpp_qsv `Parsed_vpp_qsv_2`, and its decoder `hevc`.
    for (const line of [
      "[Parsed_vpp_qsv_0 @ 0x1] Invalid color_matrix.",
      "[hevc_qsv @ 0x1] Error querying IO surface: unsupported (-3)",
    ]) {
      assert.deepStrictEqual(
        attribute(
          QSV_CHAIN,
          QSV_OWNERS,
          failed(
            [RECOVERED[0], line, "[AVFilterGraph @ 0x2] Error initializing filters"].join("\n"),
          ),
        ),
        unnamed,
        line,
      );
    }
  });

  it("names nothing for a run a crash signal killed, whatever part its log last named", () => {
    // Native decoders log this after a seek; the run went on past it until the SIGBUS.
    const decoderWarning = "[hevc @ 0x5d1c2a0] Could not find ref with POC 12";

    for (const tail of [decoderWarning, RECOVERED[0], HEADS.fused.join("\n")]) {
      assert.deepStrictEqual(
        attribute(QSV_CHAIN, QSV_OWNERS, failed(tail, null, "SIGBUS")),
        Attribution.Video({ named: false, suspects: [0, 1, 2, 3] }),
        tail,
      );
    }
  });

  it.prop(
    "suspects every step outside the CPU of a run a crash signal killed, whatever its log says",
    {
      lines: Schema.Array(
        Schema.Literals([
          "fused",
          "encoder",
          "mappedDecoder",
          "device",
          "audio",
          "mux",
          "input",
          "disk",
          "aftermath",
        ]),
      ),
      signal: Schema.Literals(["SIGSEGV", "SIGBUS", "SIGILL", "SIGABRT", "SIGFPE"]),
    },
    ({ lines, signal }) => {
      const tail = lines.flatMap((name) => HEADS[name]).join("\n");

      assert.deepStrictEqual(
        attribute(UPLOAD_CHAIN, UPLOAD_OWNERS, failed(tail, null, signal)),
        Attribution.Video({ named: false, suspects: [1, 2, 3] }),
      );
    },
  );
});

const AnyDiagnosis = Schema.Literals([
  "Capacity",
  "Capability",
  "Source",
  "Undecided",
  "NotVideo",
  "Unexplained",
]);

const diagnosisOf = (name: typeof AnyDiagnosis.Type, impl: ImplId): Diagnosis => {
  const diagnoses: Readonly<Record<typeof AnyDiagnosis.Type, Diagnosis>> = {
    Capacity: Diagnosis.Capacity({ impls: [impl] }),
    Capability: Diagnosis.Capability({ keys: [], impls: [impl] }),
    Source: Diagnosis.Source({ impls: [impl] }),
    Undecided: Diagnosis.Undecided({ impls: [impl] }),
    NotVideo: Diagnosis.NotVideo({ reason: "audio" }),
    Unexplained: Diagnosis.Unexplained(),
  };

  return diagnoses[name];
};

describe("advance", () => {
  it.prop(
    "ends within three runs, and exclusions only grow",
    {
      diagnoses: Schema.Array(AnyDiagnosis),
      steps: Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 }))),
    },
    ({ diagnoses, steps }) => {
      let state: RecoveryState = fresh;
      let runs = 1;

      for (const [index, name] of diagnoses.entries()) {
        const impl = QSV_CHAIN.steps[steps[index] ?? 0]?.impl ?? ImplId("decode.qsv");
        const next = advance(state, diagnosisOf(name, impl), QSV_CHAIN);

        if (Recovery.$is("GiveUp")(next)) break;

        for (const excluded of state.excluded) assert.isTrue(next.state.excluded.has(excluded));
        state = next.state;
        runs += 1;
      }

      assert.isAtMost(runs, 3);
    },
  );

  it("replans without the suspect first, then without every GPU row, then gives up", () => {
    const first = advance(
      fresh,
      Diagnosis.Capability({ keys: [], impls: [ImplId("tonemap.qsv")] }),
      QSV_CHAIN,
    );

    assert.isTrue(Recovery.$is("Replan")(first));

    if (!Recovery.$is("Replan")(first)) return;
    assert.deepStrictEqual([...first.state.excluded], [ImplId("tonemap.qsv")]);

    const second = advance(
      first.state,
      Diagnosis.Source({ impls: [ImplId("encode.qsv.h264")] }),
      QSV_CHAIN,
    );

    assert.isTrue(Recovery.$is("Replan")(second));

    if (!Recovery.$is("Replan")(second)) return;
    assert.isTrue(second.state.excluded.has(ImplId("decode.vaapi")));
    assert.isFalse(second.state.excluded.has(ImplId("encode.cpu.h264")));
    assert.isTrue(
      Recovery.$is("GiveUp")(advance(second.state, Diagnosis.Unexplained(), QSV_CHAIN)),
    );
  });

  it("falls from a run that kept HDR to SDR: its HDR target set aside on every path, not its row", () => {
    const kept = chain(
      "qsv",
      [
        [Op.Decode({ codec: "hevc" }), "decode.cpu"],
        [Op.Scale({ width: 1280, height: 720, depth: 10 }), "scale.cpu"],
        [
          Op.Encode({ target: hdrTarget("hdr10"), bitrate: 6_000_000, level: undefined }),
          "encode.cpu.hevc",
        ],
      ],
      HDR,
      [hdrTarget("hdr10")],
    );

    for (const [named, diagnosis] of [
      ["named", Diagnosis.Source({ impls: [ImplId("encode.cpu.hevc"), ImplId("scale.cpu")] })],
      ["unexplained", Diagnosis.Unexplained()],
    ] as const) {
      const next = advance(fresh, diagnosis, kept);

      assert.isTrue(Recovery.$is("Replan")(next), named);

      if (!Recovery.$is("Replan")(next)) return;
      assert.isFalse(
        next.state.excluded.has(ImplId("encode.cpu.hevc")),
        "the row still encodes SDR",
      );
      assert.deepStrictEqual(
        [...next.state.setAside],
        [
          "encode.cpu.hevc:10/crf/pq",
          "encode.qsv.hevc:10/cbr/pq",
          "encode.vaapi.hevc:10/cbr/pq",
          "encode.nvenc.hevc:10/vbr/pq",
        ],
      );
    }
  });

  it("spills off every NVENC encoder on session exhaustion for both SDR and HDR runs", () => {
    const nvencSdr = chain(
      "nvenc",
      [
        [Op.Decode({ codec: "h264" }), "decode.nvenc"],
        [Op.Scale({ width: 1280, height: 720, depth: 8 }), "scale.nvenc"],
        [
          Op.Encode({ target: sdrTarget("h264"), bitrate: 8_000_000, level: undefined }),
          "encode.nvenc.h264",
        ],
      ],
      { ...HDR, codec: "h264", pixelFormat: "yuv420p", depth: 8, colour: SDR_BT709 },
    );

    const nvencHdr10 = chain(
      "nvenc",
      [
        [Op.Decode({ codec: "hevc" }), "decode.nvenc"],
        [Op.Scale({ width: 1280, height: 720, depth: 10 }), "scale.nvenc"],
        [
          Op.Encode({ target: hdrTarget("hdr10"), bitrate: 6_000_000, level: undefined }),
          "encode.nvenc.hevc",
        ],
      ],
      HDR,
      [hdrTarget("hdr10")],
    );

    const nvencHlg = chain(
      "nvenc",
      [
        [Op.Decode({ codec: "hevc" }), "decode.nvenc"],
        [Op.Scale({ width: 1280, height: 720, depth: 10 }), "scale.nvenc"],
        [
          Op.Encode({ target: hdrTarget("hlg"), bitrate: 6_000_000, level: undefined }),
          "encode.nvenc.hevc",
        ],
      ],
      { ...HDR, colour: colourOf("hlg") },
      [hdrTarget("hlg")],
    );

    const exhausted = Diagnosis.Capacity({ impls: NVENC_ENCODE_ROWS });

    for (const [label, pipeline] of [
      ["sdr", nvencSdr],
      ["hdr10", nvencHdr10],
      ["hlg", nvencHlg],
    ] as const) {
      const next = advance(fresh, exhausted, pipeline);

      assert.isTrue(Recovery.$is("Replan")(next), label);

      if (!Recovery.$is("Replan")(next)) return;
      assert.deepStrictEqual(
        [...next.state.excluded],
        [ImplId("encode.nvenc.h264"), ImplId("encode.nvenc.hevc"), ImplId("encode.nvenc.av1")],
        `${label}: excludes all NVENC encoders`,
      );
      assert.isEmpty([...next.state.setAside], `${label}: keeps HDR targets eligible elsewhere`);
    }

    // A non-exhaustion HDR failure on NVENC still falls to SDR on the same encoder row.
    const hdrCapability = advance(
      fresh,
      Diagnosis.Capability({ keys: [], impls: [ImplId("encode.nvenc.hevc")] }),
      nvencHdr10,
    );

    assert.isTrue(Recovery.$is("Replan")(hdrCapability));

    if (!Recovery.$is("Replan")(hdrCapability)) return;
    assert.isFalse(hdrCapability.state.excluded.has(ImplId("encode.nvenc.hevc")));
    assert.isTrue(
      hdrCapability.state.setAside.has(capabilityKey(ImplId("encode.nvenc.hevc"), "10/vbr/pq")),
    );

    const hdrCrash = advance(
      fresh,
      Diagnosis.Undecided({
        impls: [ImplId("decode.nvenc"), ImplId("scale.nvenc"), ImplId("encode.nvenc.hevc")],
      }),
      nvencHlg,
    );

    assert.isTrue(Recovery.$is("Replan")(hdrCrash));

    if (!Recovery.$is("Replan")(hdrCrash)) return;
    assert.isFalse(hdrCrash.state.excluded.has(ImplId("encode.nvenc.hevc")));
    assert.isTrue(
      hdrCrash.state.setAside.has(capabilityKey(ImplId("encode.nvenc.hevc"), "10/vbr/hlg")),
    );
  });

  it("goes to the CPU at once for a failure that points at nothing, and gives up on the CPU", () => {
    const cpu = chain("qsv", [
      [Op.Decode({ codec: "hevc" }), "decode.cpu"],
      [Op.Scale({ width: 1280, height: 720, depth: 10 }), "scale.cpu"],
      [Op.ToneMap(), "tonemap.cpu"],
      [
        Op.Encode({ target: sdrTarget("h264"), bitrate: 8_000_000, level: undefined }),
        "encode.cpu.h264",
      ],
    ]);

    assert.isTrue(
      Recovery.$is("Replan")(advance(fresh, Diagnosis.NotVideo({ reason: "audio" }), QSV_CHAIN)),
    );
    assert.isTrue(Recovery.$is("GiveUp")(advance(fresh, Diagnosis.Unexplained(), cpu)));
    assert.isTrue(
      Recovery.$is("GiveUp")(advance(fresh, Diagnosis.NotVideo({ reason: "spawn" }), QSV_CHAIN)),
    );
  });
});
