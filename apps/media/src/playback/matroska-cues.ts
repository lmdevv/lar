/**
 * Reads video keyframe times from a Matroska file's Cues index without reading its media data.
 * Matroska muxers (mkvmerge, ffmpeg) write a cue point for every video keyframe, so the index
 * gives copy-mode HLS its segment boundaries in a few small reads instead of a full-file scan.
 *
 * The parser follows the EBML structure: the Segment's SeekHead locates Info (timestamp scale),
 * Tracks (which track is video), and Cues. Files without Cues return `Option.none()`.
 *
 * It also reads whether the first group of pictures holds pictures timed before 0, from the block
 * headers of the first cluster alone (`hidesLeadingPictures`).
 */
import { Effect, Option } from "effect";

/** Reads `length` bytes at `position`; a shorter result means the file ended. */
export type ReadAt<E> = (position: number, length: number) => Effect.Effect<Uint8Array, E>;

const ID = {
  ebml: 0x1a_45_df_a3,
  segment: 0x18_53_80_67,
  seekHead: 0x11_4d_9b_74,
  seek: 0x4d_bb,
  seekId: 0x53_ab,
  seekPosition: 0x53_ac,
  info: 0x15_49_a9_66,
  timestampScale: 0x2a_d7_b1,
  tracks: 0x16_54_ae_6b,
  trackEntry: 0xae,
  trackNumber: 0xd7,
  trackType: 0x83,
  chapters: 0x10_43_a7_70,
  edition: 0x45_b9,
  ordered: 0x45_dd,
  chapter: 0xb6,
  chapterSegmentUid: 0x6e_67,
  chapterEditionUid: 0x6e_bc,
  cues: 0x1c_53_bb_6b,
  cuePoint: 0xbb,
  cueTime: 0xb3,
  cueTrackPositions: 0xb7,
  cueTrack: 0xf7,
  cluster: 0x1f_43_b6_75,
  clusterTimestamp: 0xe7,
  simpleBlock: 0xa3,
  blockGroup: 0xa0,
  block: 0xa1,
  referenceBlock: 0xfb,
} as const;

const VIDEO_TRACK_TYPE = 1;

const DEFAULT_TIMESTAMP_SCALE = 1_000_000;

const HEADER_BYTES = 12;

const MAX_ELEMENT_BYTES = 64 * 1024 * 1024;

const MAX_TOP_LEVEL_STEPS = 256;

interface Vint {
  readonly value: number;
  readonly length: number;
  /** All value bits set: the EBML "unknown size" marker. */
  readonly unknown: boolean;
}

/** Reads an EBML variable-length integer; `keepMarker` keeps the length bit (element IDs). */
const readVint = (bytes: Uint8Array, offset: number, keepMarker: boolean): Vint | undefined => {
  const first = bytes[offset];

  if (first === undefined || first === 0) return undefined;
  const length = Math.clz32(first) - 23;

  if (length > 8 || offset + length > bytes.length) return undefined;
  let value = keepMarker ? first : first & (0xff >> length);
  let allOnes = value === 0xff >> length;

  for (let index = 1; index < length; index += 1) {
    const byte = bytes[offset + index] ?? 0;
    value = value * 256 + byte;
    allOnes &&= byte === 0xff;
  }

  return { value, length, unknown: !keepMarker && allOnes };
};

interface Element {
  readonly id: number;
  readonly dataStart: number;
  readonly size: number | undefined;
}

const readHeader = (bytes: Uint8Array, offset: number): Element | undefined => {
  const id = readVint(bytes, offset, true);

  if (id === undefined) return undefined;
  const size = readVint(bytes, offset + id.length, false);

  if (size === undefined) return undefined;

  return {
    id: id.value,
    dataStart: offset + id.length + size.length,
    size: size.unknown ? undefined : size.value,
  };
};

const children = (bytes: Uint8Array, start: number, end: number): ReadonlyArray<Element> => {
  const found: Array<Element> = [];
  let offset = start;

  while (offset < end) {
    const element = readHeader(bytes, offset);

    if (element?.size === undefined || element.dataStart + element.size > end) break;
    found.push(element);
    offset = element.dataStart + element.size;
  }

  return found;
};

/** The longest unsigned integer element EBML allows, in bytes. */
const MAX_UINT_BYTES = 8;

/** An unsigned integer element's value; an element longer than 8 bytes is not an integer. */
const uint = (bytes: Uint8Array, element: Element): number | undefined => {
  if (element.size === undefined || element.size > MAX_UINT_BYTES) return undefined;
  let value = 0;

  for (let index = 0; index < element.size; index += 1) {
    value = value * 256 + (bytes[element.dataStart + index] ?? 0);
  }

  return value;
};

const childrenOf = (bytes: Uint8Array, element: Element): ReadonlyArray<Element> =>
  children(bytes, element.dataStart, element.dataStart + (element.size ?? 0));

/** A complete set of children. A malformed tail could hide an ordered flag or segment link. */
const completeChildren = (bytes: Uint8Array, element: Element) => {
  const fields = childrenOf(bytes, element);
  const last = fields.at(-1);

  return last !== undefined &&
    last.dataStart + (last.size ?? 0) === element.dataStart + (element.size ?? 0)
    ? fields
    : undefined;
};

/**
 * Whether ffprobe's chapters belong to one flat, local edition on the file's timeline.
 * ffprobe omits EditionFlagOrdered even when the edition changes playback order. If the head
 * lacks a complete Chapters element we cannot verify the edition, so keep it for navigation only.
 */
export const hasLinearChapters = (head: Uint8Array, count: number): boolean => {
  const ebml = readHeader(head, 0);

  if (ebml?.id !== ID.ebml || ebml.size === undefined) return false;
  const segment = readHeader(head, ebml.dataStart + ebml.size);

  if (segment?.id !== ID.segment) return false;
  const end = Math.min(head.length, segment.dataStart + (segment.size ?? head.length));
  const tables = children(head, segment.dataStart, end).filter((item) => item.id === ID.chapters);
  const [table] = tables;

  if (table === undefined || tables.length !== 1) return false;
  const editions = completeChildren(head, table)?.filter((item) => item.id === ID.edition);
  const edition = editions?.[0];

  if (edition === undefined || editions?.length !== 1) return false;
  const fields = completeChildren(head, edition);

  if (fields === undefined) return false;
  let chapters = 0;

  for (const field of fields) {
    if (field.id === ID.ordered && uint(head, field) !== 0) return false;

    if (field.id !== ID.chapter) continue;
    const atom = completeChildren(head, field);

    if (
      atom === undefined ||
      atom.some(
        (item) =>
          item.id === ID.chapter ||
          item.id === ID.chapterSegmentUid ||
          item.id === ID.chapterEditionUid,
      )
    )
      return false;

    chapters += 1;
  }

  return chapters === count;
};

const firstUint = (bytes: Uint8Array, parent: Element, id: number): number | undefined => {
  const child = childrenOf(bytes, parent).find((element) => element.id === id);

  return child === undefined ? undefined : uint(bytes, child);
};

/** Seek positions (relative to the segment data) by element ID. */
const seekPositions = (bytes: Uint8Array, seekHead: Element): ReadonlyMap<number, number> => {
  const positions = new Map<number, number>();

  for (const seek of childrenOf(bytes, seekHead).filter((element) => element.id === ID.seek)) {
    const fields = childrenOf(bytes, seek);
    const idField = fields.find((element) => element.id === ID.seekId);
    const position = fields.find((element) => element.id === ID.seekPosition);

    const id = idField === undefined ? undefined : uint(bytes, idField);
    const at = position === undefined ? undefined : uint(bytes, position);

    if (id === undefined || at === undefined) continue;
    positions.set(id, at);
  }

  return positions;
};

const videoTrackNumber = (bytes: Uint8Array, tracks: Element): number | undefined =>
  childrenOf(bytes, tracks)
    .filter((element) => element.id === ID.trackEntry)
    .map((entry) => ({
      number: firstUint(bytes, entry, ID.trackNumber),
      type: firstUint(bytes, entry, ID.trackType),
    }))
    .find((entry) => entry.type === VIDEO_TRACK_TYPE)?.number;

const cueTimes = (
  bytes: Uint8Array,
  cues: Element,
  track: number | undefined,
): ReadonlyArray<number> =>
  childrenOf(bytes, cues)
    .filter((element) => element.id === ID.cuePoint)
    .flatMap((point) => {
      const fields = childrenOf(bytes, point);
      const cueTime = fields.find((element) => element.id === ID.cueTime);
      const time = cueTime === undefined ? undefined : uint(bytes, cueTime);

      const tracks = fields
        .filter((element) => element.id === ID.cueTrackPositions)
        .map((positions) => firstUint(bytes, positions, ID.cueTrack));

      return time !== undefined && (track === undefined || tracks.includes(track)) ? [time] : [];
    });

/** Where a Matroska file's pictures start: its first cluster and its video track's number. */
export interface MatroskaStart {
  /** The first cluster's position in the file. */
  readonly cluster: number;
  readonly track: number;
  /** The bytes the index read from the file's start, which often hold the first cluster's head. */
  readonly head: Uint8Array;
}

/** A Matroska file's video keyframes, and where its pictures start when the head says. */
export interface MatroskaKeyframes {
  /** Keyframe times in seconds, ascending. */
  readonly times: ReadonlyArray<number>;
  readonly start: MatroskaStart | undefined;
}

/**
 * The video keyframes, from the Cues of the Matroska file behind `read`. `Option.none()` when the
 * file is not Matroska or has no usable Cues.
 */
export const readMatroskaKeyframes = Effect.fnUntraced(function* <E>(read: ReadAt<E>) {
  const head = yield* read(0, 64 * 1024);
  const ebml = readHeader(head, 0);

  if (ebml?.id !== ID.ebml || ebml.size === undefined) return Option.none<MatroskaKeyframes>();
  const segment = readHeader(head, ebml.dataStart + ebml.size);

  if (segment?.id !== ID.segment) return Option.none<MatroskaKeyframes>();
  const segmentStart = segment.dataStart;

  const readElement = Effect.fnUntraced(function* (position: number) {
    const header = yield* read(position, HEADER_BYTES);
    const element = readHeader(header, 0);

    if (element?.size === undefined || element.size > MAX_ELEMENT_BYTES) return undefined;
    const bytes = yield* read(position, element.dataStart + element.size);

    return { bytes, element };
  });

  const found = new Map<number, { readonly bytes: Uint8Array; readonly element: Element }>();
  let seeks: ReadonlyMap<number, number> = new Map();
  let position = segmentStart;
  let firstCluster: number | undefined;

  // Walk top-level elements until the first cluster; most muxers put SeekHead, Info, and Tracks there.
  for (let step = 0; step < MAX_TOP_LEVEL_STEPS; step += 1) {
    const header = readHeader(yield* read(position, HEADER_BYTES), 0);

    if (header?.id === ID.cluster) firstCluster = position;

    if (header?.size === undefined || header.id === ID.cluster) break;

    if (
      header.id === ID.seekHead ||
      header.id === ID.info ||
      header.id === ID.tracks ||
      header.id === ID.cues
    ) {
      const whole = yield* readElement(position);

      if (whole !== undefined) found.set(header.id, whole);

      if (whole !== undefined && header.id === ID.seekHead) {
        seeks = new Map([...seeks, ...seekPositions(whole.bytes, whole.element)]);
      }
    }

    position += header.dataStart + header.size;
  }

  for (const id of [ID.info, ID.tracks, ID.cues]) {
    const seekPosition = seeks.get(id);

    if (found.has(id) || seekPosition === undefined) continue;
    const whole = yield* readElement(segmentStart + seekPosition);

    if (whole?.element.id === id) found.set(id, whole);
  }

  const cues = found.get(ID.cues);

  if (cues === undefined) return Option.none<MatroskaKeyframes>();
  const info = found.get(ID.info);
  const tracks = found.get(ID.tracks);

  const scale =
    (info === undefined ? undefined : firstUint(info.bytes, info.element, ID.timestampScale)) ??
    DEFAULT_TIMESTAMP_SCALE;

  const track = tracks === undefined ? undefined : videoTrackNumber(tracks.bytes, tracks.element);

  const times = [...new Set(cueTimes(cues.bytes, cues.element, track))].toSorted(
    (left, right) => left - right,
  );

  return times.length === 0
    ? Option.none<MatroskaKeyframes>()
    : Option.some<MatroskaKeyframes>({
        times: times.map((time) => (time * scale) / 1e9),
        start:
          firstCluster === undefined || track === undefined
            ? undefined
            : { cluster: firstCluster, track, head },
      });
});

/** How many video blocks after the first keyframe the walk reads at most. */
const LEADING_BLOCKS = 32;

/** How many element headers, the cluster's and its groups', the walk reads at most. */
const MAX_HEADERS = 1024;

/** How many bytes the walk reads at most past the head, in chunks of `CHUNK_BYTES`. */
const MAX_WALK_BYTES = 4 * 1024 * 1024;

/**
 * How much the walk reads at once past the bytes it holds: enough for the block headers after a
 * keyframe in one read, small enough to cost a slow share little more than the read's round trip.
 */
const CHUNK_BYTES = 8 * 1024;

/** Bytes read from a file, and where they start. */
interface Chunk {
  readonly at: number;
  readonly bytes: Uint8Array;
}

/** A block's track, its time relative to its cluster, and whether it begins a group. */
interface BlockHead {
  readonly track: number;
  readonly time: number;
  readonly keyframe: boolean;
}

/** The track, signed 16-bit time, and flags that open a (Simple)Block's payload. */
const blockFields = (
  bytes: Uint8Array,
): (Omit<BlockHead, "keyframe"> & { readonly flags: number }) | undefined => {
  const track = readVint(bytes, 0, false);
  const at = track?.length ?? 0;

  if (track === undefined || bytes.length < at + 3) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  return { track: track.value, time: view.getInt16(at), flags: view.getUint8(at + 2) };
};

/**
 * Whether the first group of pictures of the Matroska file behind `read` holds pictures timed
 * before 0, which ffmpeg's demuxer reads with no time: a video-only trim of an open GOP keeps its
 * keyframe's leading pictures so, for decoding alone. It walks the block headers of the first
 * cluster from `start`, from the head's bytes where they hold them and reading no picture data,
 * and stops at the first video block after the keyframe that is not a leading picture (timed at or
 * after the keyframe), at the next keyframe, at the cluster's end, or at its bounds in element
 * headers and bytes, all of which read as nothing hidden. No size field sizes a read or a loop
 * past those bounds: a cluster timestamp longer than an integer reads as nothing hidden too.
 */
export const hidesLeadingPictures = Effect.fnUntraced(function* <E>(
  read: ReadAt<E>,
  start: MatroskaStart,
) {
  let chunk: Chunk = { at: 0, bytes: start.head };

  // The bytes read past the head and the headers read so far, and whether a bound stopped the
  // walk, which then reads as nothing hidden.
  const used = { bytes: 0, headers: 0, bounded: false };

  // `length` bytes at `position`, from the chunk read last where it holds them; none, and the walk
  // bounded, where a read would pass the walk's byte budget.
  const bytesAt = Effect.fnUntraced(function* (position: number, length: number) {
    if (position < chunk.at || position + length > chunk.at + chunk.bytes.length) {
      const wanted = Math.max(CHUNK_BYTES, length);

      if (used.bytes + wanted > MAX_WALK_BYTES) {
        used.bounded = true;

        return new Uint8Array();
      }

      chunk = { at: position, bytes: yield* read(position, wanted) };
      used.bytes += chunk.bytes.length;
    }

    return chunk.bytes.subarray(position - chunk.at, position - chunk.at + length);
  });

  // The element whose header starts at `position`, its data's start a position in the file.
  const headerAt = Effect.fnUntraced(function* (position: number) {
    used.headers += 1;

    if (used.headers > MAX_HEADERS) {
      used.bounded = true;

      return undefined;
    }

    const element = readHeader(yield* bytesAt(position, HEADER_BYTES), 0);

    return element === undefined
      ? undefined
      : { ...element, dataStart: position + element.dataStart };
  });

  // The head of the block `element` holds: a SimpleBlock's, or a BlockGroup's Block's, a group
  // with no ReferenceBlock beginning a group of pictures.
  const blockAt = Effect.fnUntraced(function* (element: Element) {
    if (element.id === ID.simpleBlock) {
      const fields = blockFields(yield* bytesAt(element.dataStart, 12));

      return fields === undefined
        ? undefined
        : { ...fields, keyframe: (fields.flags & 0x80) !== 0 };
    }

    let fields: ReturnType<typeof blockFields>;
    let referenced = false;
    const end = element.dataStart + (element.size ?? 0);

    for (let at = element.dataStart; at < end;) {
      const child = yield* headerAt(at);

      if (used.bounded || child?.size === undefined) break;

      if (child.id === ID.block) fields = blockFields(yield* bytesAt(child.dataStart, 12));
      referenced ||= child.id === ID.referenceBlock;
      at = child.dataStart + child.size;
    }

    return fields === undefined ? undefined : { ...fields, keyframe: !referenced };
  });

  const cluster = yield* headerAt(start.cluster);

  if (cluster?.id !== ID.cluster) return false;
  const end = cluster.dataStart + (cluster.size ?? MAX_ELEMENT_BYTES);
  let clusterTime: number | undefined;
  let keyframe: number | undefined;
  let videoBlocks = 0;

  for (let at = cluster.dataStart; at < end;) {
    const element = yield* headerAt(at);

    if (element?.size === undefined || element.id === ID.cluster) return false;

    if (element.id === ID.clusterTimestamp) {
      if (element.size > MAX_UINT_BYTES) return false;
      clusterTime = uint(yield* bytesAt(element.dataStart, element.size), {
        ...element,
        dataStart: 0,
      });

      if (used.bounded) return false;
    } else if (element.id === ID.simpleBlock || element.id === ID.blockGroup) {
      const block = yield* blockAt(element);

      if (used.bounded) return false;

      if (block?.track === start.track) {
        if (clusterTime === undefined) return false;
        const time = clusterTime + block.time;

        if (keyframe === undefined) {
          if (block.keyframe) keyframe = time;
        } else {
          if (time < 0) return true;

          if (block.keyframe || time >= keyframe || (videoBlocks += 1) > LEADING_BLOCKS) {
            return false;
          }
        }
      }
    }

    at = element.dataStart + element.size;
  }

  return false;
});
