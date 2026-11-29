/**
 * Dolby Vision RPUs for fixtures, which no encoder here writes from nothing: a profile 8 RPU whose
 * reshaping leaves the base layer as it is, in the RPU syntax ffmpeg's HEVC decoder reads (type 2,
 * format 18, sequence information, one linear piece per channel, no display management), and a
 * raw HEVC stream with one after each picture, where RPUs go; and a raw stream cut mid-group.
 */

/** Bits, each 0 or 1, written most significant first. */
type Bits = ReadonlyArray<number>;

const bits = (value: number, count: number): Bits =>
  Array.from({ length: count }, (_, index) => (value >> (count - 1 - index)) & 1);

/** `value` in unsigned Exp-Golomb code. */
const ue = (value: number): Bits => {
  const coded = value + 1;
  const length = Math.floor(Math.log2(coded)) + 1;

  return [...bits(0, length - 1), ...bits(coded, length)];
};

/** `value` in signed Exp-Golomb code. */
const se = (value: number): Bits => ue(value > 0 ? 2 * value - 1 : -2 * value);

/** The fraction bits of the RPU's fixed-point coefficients. */
const COEF_LOG2_DENOM = 23;

/** A fixed-point coefficient with integer part `whole` and no fraction. */
const coefficient = (whole: number): Bits => [...se(whole), ...bits(0, COEF_LOG2_DENOM)];

/** The base layer's bit depth, which a reshaping curve's pivots are coded in. */
const BL_BIT_DEPTH = 10;

/** One channel's curve: the base layer's whole range, mapped by `y = x`. */
const IDENTITY_PIVOTS: Bits = [...ue(0), ...bits(0, BL_BIT_DEPTH), ...bits(1023, BL_BIT_DEPTH)];

const IDENTITY_PIECE: Bits = [...ue(0), ...ue(0), 0, ...coefficient(0), ...coefficient(1)];

const RPU_BITS: Bits = [
  ...bits(2, 6), // rpu_type
  ...bits(18, 11), // rpu_format
  ...bits(1, 4), // vdr_rpu_profile: with no residual, profile 8
  ...bits(0, 4), // vdr_rpu_level
  1, // vdr_seq_info_present_flag
  0, // chroma_resampling_explicit_filter_flag
  ...bits(0, 2), // coefficient_data_type: fixed point
  ...ue(COEF_LOG2_DENOM),
  ...bits(1, 2), // vdr_rpu_normalized_idc
  0, // bl_video_full_range_flag
  ...ue(BL_BIT_DEPTH - 8),
  ...ue(2), // el_bit_depth_minus8
  ...ue(4), // vdr_bit_depth_minus8
  0, // spatial_resampling_filter_flag
  ...bits(0, 3), // reserved, DM compression
  0, // el_spatial_resampling_filter_flag
  1, // disable_residual_flag
  0, // vdr_dm_metadata_present_flag
  0, // use_prev_vdr_rpu_flag
  ...ue(0), // vdr_rpu_id
  ...ue(0), // mapping_color_space
  ...ue(0), // mapping_chroma_format_idc
  ...IDENTITY_PIVOTS,
  ...IDENTITY_PIVOTS,
  ...IDENTITY_PIVOTS,
  ...ue(0), // num_x_partitions_minus1
  ...ue(0), // num_y_partitions_minus1
  ...IDENTITY_PIECE,
  ...IDENTITY_PIECE,
  ...IDENTITY_PIECE,
];

const bytesOf = (written: Bits): Uint8Array => {
  const padded = [...written, ...bits(0, (8 - (written.length % 8)) % 8)];

  return Uint8Array.from({ length: padded.length / 8 }, (_, index) =>
    padded.slice(index * 8, index * 8 + 8).reduce<number>((byte, bit) => (byte << 1) | bit, 0),
  );
};

/** MPEG-2's CRC-32 of `data`, which an RPU ends with. */
const crc32 = (data: Uint8Array): number => {
  let crc = 0xff_ff_ff_ff;

  for (const byte of data) {
    crc ^= byte << 24;

    for (let bit = 0; bit < 8; bit += 1) {
      crc = crc & 0x80_00_00_00 ? (crc << 1) ^ 0x04_c1_1d_b7 : crc << 1;
    }
  }

  return crc >>> 0;
};

/** `payload` with emulation prevention bytes, as a NAL unit carries it. */
const escaped = (payload: Uint8Array): Uint8Array => {
  const out: Array<number> = [];
  let zeros = 0;

  for (const byte of payload) {
    if (zeros >= 2 && byte <= 3) {
      out.push(3);
      zeros = 0;
    }

    out.push(byte);
    zeros = byte === 0 ? zeros + 1 : 0;
  }

  return Uint8Array.from(out);
};

/** The RPU NAL unit, type 62 in layer 0 at temporal id 0, as HEVC carries Dolby Vision's RPUs. */
const RPU_NAL: Uint8Array = (() => {
  const body = bytesOf(RPU_BITS);
  const crc = crc32(body);

  return Uint8Array.from([
    0x7c,
    0x01,
    ...escaped(
      Uint8Array.from([
        0x19,
        ...body,
        (crc >>> 24) & 0xff,
        (crc >>> 16) & 0xff,
        (crc >>> 8) & 0xff,
        crc & 0xff,
        0x80,
      ]),
    ),
  ]);
})();

/** The NAL units of raw HEVC `stream`, without their start codes. */
const nalUnits = (stream: Uint8Array): ReadonlyArray<Uint8Array> => {
  const starts: Array<{ readonly at: number; readonly code: number }> = [];

  for (let index = 0; index + 2 < stream.length; index += 1) {
    if (stream[index] === 0 && stream[index + 1] === 0 && stream[index + 2] === 1) {
      starts.push({ at: index + 3, code: index > 0 && stream[index - 1] === 0 ? 4 : 3 });
      index += 2;
    }
  }

  return starts.map(({ at }, index) => {
    const next = starts[index + 1];

    return stream.subarray(at, next === undefined ? stream.length : next.at - next.code);
  });
};

const START_CODE = Uint8Array.from([0, 0, 0, 1]);

/** Whether `nal` is one of a picture's slices: NAL unit types below 32. */
const isSlice = (nal: Uint8Array): boolean => ((nal[0] ?? 0) >> 1) % 64 < 32;

/**
 * Raw HEVC `stream` from its picture `index` on, every NAL unit before that picture's slice gone,
 * parameter sets included, as a cut that starts mid-group leaves it: nothing decodes until the next
 * key frame that repeats its parameter sets (libx265's `repeat-headers=1`).
 */
export const fromPicture = (stream: Uint8Array, index: number): Uint8Array => {
  const units = nalUnits(stream);
  const slices = units.flatMap((nal, at) => (isSlice(nal) ? [at] : []));
  const from = slices[index] ?? units.length;

  return Buffer.concat(units.slice(from).flatMap((nal) => [START_CODE, nal]));
};

/**
 * Raw HEVC `stream`, one slice to a picture as libx265 writes it by default, with `RPU_NAL` after
 * each picture's slice: the last NAL unit of its access unit, where the decoder looks for one.
 */
export const withRpus = (stream: Uint8Array): Uint8Array => {
  const parts: Array<Uint8Array> = [];

  for (const nal of nalUnits(stream)) {
    parts.push(START_CODE, nal);

    if (isSlice(nal)) parts.push(START_CODE, RPU_NAL);
  }

  return Buffer.concat(parts);
};
