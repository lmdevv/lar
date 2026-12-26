/**
 * Turns photo and video files into what Lar shows of them: what their metadata says, a preview, a
 * thumbnail, and a blur placeholder.
 *
 * The files come from anyone who may upload, so each tool runs as `MediaTools.photoTool` runs it, for
 * a limited time and with limited memory. The shell that starts it gets its arguments apart from the
 * command, so it reads none of them, and they are absolute paths or names of its own scratch folder,
 * which no tool takes for an option or a protocol. The previews carry the picture and its colour
 * profile and nothing else: people a photo is shared with see them, and must not learn where it was
 * taken.
 */
import { Milliseconds } from "@lar-media/contracts/units";
import {
  Clock,
  Context,
  Data,
  Effect,
  FileSystem,
  Layer,
  Path,
  type PlatformError,
  Result,
  Schema,
  Stream,
} from "effect";

import * as MediaConfig from "../media-config.ts";
import * as MediaTools from "../media/media-tools.ts";
import { DISK_FULL } from "../playback/transcode-recovery.ts";
import { TONE_MAP } from "../trickplay/trickplay-generator.ts";
import { heifPicturesOf } from "./heif-info.ts";
import {
  type Decoding,
  DRAWN,
  drawArgs,
  MAX_PIXELS,
  type Picture,
  saysFault,
  STOP_AT_FAULTS,
  stillPicture,
  storedSizeOf,
  thumbHashOf,
  toSrgb,
  withoutOddProfile,
} from "./photo-drawing.ts";
import { PLAIN_JPEG } from "./photo-format.ts";
import {
  parseTags,
  PHOTO_TAGS,
  type PhotoFile,
  photoMetadata,
  type PhotoMetadata,
  pixelsOf,
} from "./photo-metadata.ts";
import { firstFrameOf, WEBP_HEAD } from "./webp-frame.ts";

const PhotoProblem = Schema.Literals([
  "missing",
  "unsupported",
  "damaged",
  "too-large",
  "no-preview",
  "timed-out",
]);

const PROBLEMS: Readonly<Record<typeof PhotoProblem.Type, string>> = {
  missing: "it is not there, or the server may not read it",
  unsupported: "it is not a photo or video Lar can show",
  damaged: "it could not be decoded",
  "too-large": "it holds more pictures, or a larger one, than Lar decodes",
  "no-preview": "this RAW file has no JPEG embedded in it",
  "timed-out": "it took too long",
};

/**
 * One photo could not be read. `problem` says what that looks like, which is no proof that the file
 * is at fault: a busy server or a failing disk may look the same. So the job tries every photo that
 * failed, whatever failed it, a few times, spread out, before it marks it failed.
 */
export class PhotoUnreadable extends Schema.TaggedError<
  PhotoUnreadable,
  { readonly brand: unique symbol }
>()("PhotoUnreadable", {
  path: Schema.String,
  problem: PhotoProblem,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Photo unreadable: ${this.path}: ${PROBLEMS[this.problem]}`;
  }
}

/**
 * The server certainly could not do the work, whatever the photo: a tool could not be started, the
 * disk is full, or a folder cannot be written. The job tries such a photo again as it does any other.
 */
export class PhotoWorkFailed extends Schema.TaggedError<
  PhotoWorkFailed,
  { readonly brand: unique symbol }
>()("PhotoWorkFailed", { cause: Schema.Defect() }) {
  override get message(): string {
    return "Photo work failed: a tool could not run, or a folder could not be written";
  }
}

/** A photo or video as Lar keeps it. */
export interface Photo extends Pick<
  PhotoMetadata,
  "takenAt" | "takenOffset" | "takenFrom" | "camera" | "position" | "liveId"
> {
  readonly kind: "image" | "video";
  /**
   * Whether parts of the picture are missing, because its file is cut off or broken: the preview
   * shows the rest. False says only that no tool noticed any.
   */
  readonly partial: boolean;
  /**
   * The picture's size as displayed, after rotation. A RAW file's is its embedded JPEG's, which is
   * what Lar shows and may be smaller than the sensor.
   */
  readonly width: number;
  readonly height: number;
  /** Null for an image, and for a video whose file does not say. */
  readonly durationMs: Milliseconds | null;
  /** A ThumbHash of the picture, about 25 bytes. */
  readonly blur: Uint8Array;
  /** Path of the written JPEG that fits in a square of 1440 pixels. */
  readonly preview: string;
  /** Path of the written JPEG that fits in a square of 400 pixels. */
  readonly thumb: string;
}

/** Reads photo and video files, and makes what Lar shows of them. */
export interface Interface {
  /**
   * Reads the metadata of `files` in one exiftool run, and answers for each in order. A file that
   * cannot be read fails alone.
   */
  readonly read: (
    files: ReadonlyArray<PhotoFile>,
  ) => Effect.Effect<ReadonlyArray<Result.Result<PhotoMetadata, PhotoUnreadable>>, PhotoWorkFailed>;
  /**
   * Decodes one file that `read` described and writes its `preview.jpg` and `thumb.jpg` into
   * `folder`, which it makes if needed. A picture that is not whole is drawn as far as ffmpeg gets,
   * and fails as damaged when that is nowhere, as with a PNG or still WebP that lacks even its last
   * bytes, or a TIFF whose directory was at the end. An animated WebP needs only its first frame.
   * The two files move into place whole, once both are drawn, so a photo that cannot be read leaves
   * what was there.
   */
  readonly derive: (
    photo: PhotoMetadata,
    folder: string,
  ) => Effect.Effect<Photo, PhotoUnreadable | PhotoWorkFailed>;
}

/** Reads photo and video files, and makes what Lar shows of them. */
export class Service extends Context.Service<Service, Interface>()(
  "@lar-media/server/PhotoFiles",
) {}

/** Memory each tool run may allocate: 1 GiB. A 200-megapixel JPEG or HEIC decodes within it. */
const MEMORY_KIB = 1024 * 1024;

/** One file cannot be read; `derive` and `read` say which. */
class Unreadable extends Data.TaggedError("Unreadable")<{
  readonly problem: typeof PhotoProblem.Type;
  readonly cause: unknown;
}> {}

const damaged = (cause: unknown) => new Unreadable({ problem: "damaged", cause });

/**
 * How ffmpeg exits when the system refuses it more memory (ENOMEM), here that of `MEMORY_KIB`, or a
 * thread (EAGAIN).
 */
const FFMPEG_REFUSED = { memory: 244, thread: 245 };

/** Whether a run of a tool failed for what is certainly not its file's fault. */
export const isServerFault = (error: MediaTools.MediaToolFailed): boolean => {
  const neverStarted = error.exitCode === null && error.signal === null && error.cause !== null;
  const diskFull = DISK_FULL.test(error.stderrHead) || DISK_FULL.test(error.stderr);

  return neverStarted || diskFull || MediaTools.NOT_RUN.has(error.exitCode ?? 0);
};

/** What a failed run comes to: `PhotoWorkFailed` only for what is certainly not the file's fault. */
const toolFailure = (error: MediaTools.MediaToolFailed): PhotoWorkFailed | Unreadable => {
  if (isServerFault(error)) return new PhotoWorkFailed({ cause: error });

  return error.tool === "ffmpeg" && error.exitCode === FFMPEG_REFUSED.memory
    ? new Unreadable({ problem: "too-large", cause: error })
    : damaged(error);
};

/** Whether a run of ffmpeg was stopped, rather than ending by itself on a fault in the picture. */
const wasStopped = ({ cause }: Unreadable): boolean =>
  cause instanceof MediaTools.MediaToolFailed &&
  (cause.signal !== null ||
    cause.exitCode === FFMPEG_REFUSED.memory ||
    cause.exitCode === FFMPEG_REFUSED.thread);

/**
 * What heif-dec warns of when it leaves a tile of the picture blank, for which it still exits 0. It
 * has many words for a tile it cannot read, so this is any warning but the one it gives of whole
 * pictures, of two colour descriptions that disagree.
 */
const TILE_LEFT_OUT = /^Warning: (?!.*colr box and bitstream colour signalling disagree)/mu;

/**
 * The most pictures a HEIC or AVIF may list, as heif-dec decodes them all to show one. Phones write
 * a few beside the photo, such as its depth.
 */
const MAX_HEIF_PICTURES = 64;

/** Bytes that fit on any disk that is not full. */
const ROOM = new Uint8Array(64 * 1024);

const cannotWrite = (cause: PlatformError.PlatformError) => new PhotoWorkFailed({ cause });

/** The EXIF orientations that lay a picture on its side. */
const SIDEWAYS = new Set([5, 6, 7, 8]);

const VideoDescription = Schema.Struct({
  streams: Schema.Tuple([
    Schema.Struct({
      width: Schema.Int.check(Schema.isGreaterThan(0)),
      height: Schema.Int.check(Schema.isGreaterThan(0)),
      sample_aspect_ratio: Schema.optionalKey(Schema.String),
      color_transfer: Schema.optionalKey(Schema.String),
      color_primaries: Schema.optionalKey(Schema.String),
      side_data_list: Schema.optionalKey(
        Schema.Array(Schema.Struct({ rotation: Schema.optionalKey(Schema.Finite) })),
      ),
    }),
  ]),
  format: Schema.Struct({ duration: Schema.optionalKey(Schema.FiniteFromString) }),
});

/** What ffprobe is asked for `VideoDescription`. */
const VIDEO_ENTRIES = [
  "stream=width,height,sample_aspect_ratio,color_transfer,color_primaries",
  "stream_side_data=rotation",
  "format=duration",
].join(":");

const decodeVideo = Schema.decodeUnknownEffect(Schema.fromJsonString(VideoDescription));

/** The transfer functions of HDR video, HLG and PQ, which look washed out drawn as SDR. */
const HDR_TRANSFERS = new Set(["arib-std-b67", "smpte2084"]);

/** A pixel's width over its height, from ffprobe's `3:4`; 1 when the file does not say. */
const pixelAspect = (ratio: string | undefined): number => {
  const [width = 0, height = 0] = (ratio ?? "").split(":").map(Number);

  return width > 0 && height > 0 ? width / height : 1;
};

const make = Effect.gen(function* () {
  const config = yield* MediaConfig.Service;
  const tools = yield* MediaTools.Service;
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;

  /** The longest one file may take, and the longest a run over many may. */
  const limit = config.probeTimeout;

  const run = (
    tool: MediaTools.Tool,
    args: ReadonlyArray<string>,
    options: { readonly folder?: string } = {},
  ) =>
    tools
      .photoTool(tool, args, { timeout: limit, memoryKib: MEMORY_KIB, ...options })
      .pipe(Effect.mapError(toolFailure));

  // An empty `-config` keeps exiftool from running a configuration file, which is Perl.
  const exiftool = (args: ReadonlyArray<string>, options?: { readonly folder: string }) =>
    run("exiftool", ["-config", "", ...args], options);

  const withinLimit = Effect.timeoutOrElse({
    duration: limit,
    orElse: () => Effect.fail(new Unreadable({ problem: "timed-out", cause: null })),
  });

  /** Says which file could not be read, and whether that is only because it is gone. */
  const unreadable = (path: string) => (error: Unreadable) =>
    fs.access(path, { readable: true }).pipe(
      Effect.match({
        onFailure: () => new PhotoUnreadable({ path, problem: "missing", cause: error.cause }),
        onSuccess: () => new PhotoUnreadable({ path, problem: error.problem, cause: error.cause }),
      }),
    );

  const readTags = (files: ReadonlyArray<string>) =>
    exiftool([...PHOTO_TAGS, ...files]).pipe(
      Effect.flatMap(({ stdout }) => parseTags(stdout).pipe(Effect.mapError(damaged))),
    );

  const read = Effect.fn("PhotoFiles.read")(function* (
    files: ReadonlyArray<PhotoFile>,
  ): Effect.fn.Return<
    ReadonlyArray<Result.Result<PhotoMetadata, PhotoUnreadable>>,
    PhotoWorkFailed
  > {
    if (files.length === 0) return [];

    const now = yield* Clock.currentTimeMillis;

    // A file that breaks exiftool may end the run for all of them, or leave some unanswered.
    const together = yield* readTags(files.map((file) => paths.resolve(file.path))).pipe(
      Effect.catchTag("Unreadable", () => Effect.succeed(new Map<string, never>())),
    );

    return yield* Effect.forEach(files, (file) => {
      const path = paths.resolve(file.path);

      return (
        together.has(path) ? Effect.succeed(together) : readTags([path]).pipe(withinLimit)
      ).pipe(
        Effect.flatMap((found) => {
          const tags = found.get(path);

          // exiftool says something of every file it can read, if only that it knows no such type.
          if (tags === undefined) return Effect.fail(damaged("exiftool said nothing of it"));
          const metadata = photoMetadata(tags, file, path, now);

          return metadata === undefined
            ? Effect.fail(new Unreadable({ problem: "unsupported", cause: null }))
            : Effect.succeed(Result.succeed(metadata));
        }),
        Effect.catchTag("Unreadable", (error) =>
          unreadable(path)(error).pipe(Effect.map(Result.fail)),
        ),
      );
    });
  });

  /**
   * Fails when the disk is full. heif-dec and exiftool exit 0 having written half a picture to a
   * full disk, which must not pass for a photo that is cut off or damaged.
   */
  const checkRoom = (work: (name: string) => string) =>
    fs.writeFile(work("room"), ROOM).pipe(Effect.mapError(cannotWrite));

  /** Decodes `picture` into `work`; answers its stored size, its ThumbHash, and if it is whole. */
  const draw = Effect.fnUntraced(function* (picture: Picture, work: (name: string) => string) {
    const decode = (decoding: Decoding) => run("ffmpeg", drawArgs(picture, work, decoding));

    const whole = yield* decode("whole").pipe(
      Effect.map(({ stderr }) => !saysFault(stderr)),
      // A whole picture may draw at a second try after a stop, and must not pass for a partial one.
      Effect.catchTag("Unreadable", (error) =>
        wasStopped(error) ? Effect.fail(error) : Effect.succeed(false),
      ),
    );

    if (!whole) yield* decode("as-far-as-it-goes");

    // ffmpeg may exit 0 without a picture, and then writes empty files or none.
    const [pam, described, ...jpegs] = yield* Effect.all([
      fs.readFile(work(DRAWN.blur)),
      fs.readFileString(work(DRAWN.size)),
      fs.readFile(work(DRAWN.preview)),
      fs.readFile(work(DRAWN.thumb)),
    ]).pipe(Effect.mapError(damaged));

    const blur = thumbHashOf(pam);
    const size = picture.size ?? storedSizeOf(described);

    if (blur === undefined || size === undefined) return yield* damaged("ffmpeg drew no picture");

    yield* Effect.forEach([DRAWN.preview, DRAWN.thumb], (name, index) => {
      const jpeg = withoutOddProfile(jpegs[index] ?? new Uint8Array());

      return jpeg === undefined
        ? Effect.void
        : fs.writeFile(work(name), jpeg).pipe(Effect.mapError(cannotWrite));
    });

    return { blur, partial: !whole, ...size };
  });

  const drawStill = Effect.fnUntraced(function* (
    picture: Picture,
    orientation: number,
    work: (name: string) => string,
  ) {
    const { blur, partial, width, height } = yield* draw(picture, work);

    return {
      kind: "image",
      partial,
      blur,
      durationMs: null,
      ...(SIDEWAYS.has(orientation) ? { width: height, height: width } : { width, height }),
    } as const;
  });

  /** The WebP `still`, or for an animated one a still copy of its first frame, in `work`. */
  const webpPicture = Effect.fnUntraced(function* (still: Picture, work: (name: string) => string) {
    const head = fs.stream(still.path, { bytesToRead: WEBP_HEAD });
    const frame = firstFrameOf(yield* Stream.mkUint8Array(head).pipe(Effect.mapError(damaged)));

    if (frame === undefined) return still;
    const { start, offset, length, size, inPlace } = frame;
    const path = work("frame.webp");

    yield* Stream.make(start).pipe(
      Stream.concat(fs.stream(still.path, { offset, bytesToRead: length })),
      Stream.run(fs.sink(path)),
      Effect.mapError(cannotWrite),
    );

    return { ...still, path, size, before: [...still.before, inPlace] };
  });

  /** Draws a HEIC or AVIF from the JPEG heif-dec makes of it, upright and with its profile. */
  const drawHeif = Effect.fnUntraced(function* (path: string, work: (name: string) => string) {
    const listed = yield* run("heif-info", [path]);
    const pictures = heifPicturesOf(listed.stdout);
    const index = pictures.findIndex((picture) => picture.primary);
    const primary = pictures[index];

    if (pictures.length > MAX_HEIF_PICTURES) {
      return yield* new Unreadable({ problem: "too-large", cause: null });
    }

    if (primary === undefined) return yield* damaged("heif-info lists no primary picture");

    // heif-dec decodes four tiles at once. One thread for each keeps the threads' stacks, which
    // count as memory, from growing with the server's cores.
    const { stderr } = yield* run("heif-dec", [
      "--quiet",
      "--codec-threads",
      "1",
      // A JPEG has no transparency.
      "--transparency-composition-mode",
      "white",
      "-q",
      "92",
      path,
      work("decoded.jpg"),
    ]);

    yield* checkRoom(work);

    // heif-dec numbers its files from 1 when it writes several.
    const decoded = work(
      pictures.length === 1 ? "decoded.jpg" : `decoded-${String(index + 1)}.jpg`,
    );

    const picture = {
      ...stillPicture(decoded, PLAIN_JPEG, 1),
      after: primary.colour === null ? [] : toSrgb(primary.colour),
    };

    const drawn = yield* drawStill(picture, 1, work);

    return { ...drawn, partial: drawn.partial || TILE_LEFT_OUT.test(stderr) };
  });

  /** The JPEG with the most pixels of those embedded in a RAW file. */
  const embeddedJpeg = Effect.fnUntraced(function* (path: string, work: (name: string) => string) {
    // Each embedded picture goes to a file named by its tag. exiftool finds codes in the path of
    // these files, such as `%d`, and splits up that of the RAW file, which a line break in a
    // folder's name breaks; so it runs in the scratch folder, on a link of a plain name. That name
    // must not be an extension it knows, such as `raw`, which it would take for the file's format.
    const scratch = work("");

    yield* fs.symlink(path, work("photo")).pipe(Effect.mapError(cannotWrite));
    yield* exiftool(["-q", "-q", "-a", "-b", "-W!", "%t%c.%s", "-preview:all", "photo"], {
      folder: scratch,
    });

    yield* checkRoom(work);

    // Every JPEG in the folder.
    const jpegs = yield* readTags(["-ext", "jpg", scratch]);

    const [largest] = [...jpegs]
      .map(([jpeg, tags]) => ({ jpeg, pixels: pixelsOf(tags) ?? 0 }))
      .toSorted((left, right) => right.pixels - left.pixels);

    return largest === undefined
      ? yield* new Unreadable({ problem: "no-preview", cause: null })
      : largest.jpeg;
  });

  const drawVideo = Effect.fnUntraced(function* (
    path: string,
    demuxer: string,
    work: (name: string) => string,
  ) {
    const { stdout } = yield* run(
      "ffprobe",
      [
        ["-v", "error", "-f", demuxer, "-select_streams", "V:0"],
        ["-show_entries", VIDEO_ENTRIES, "-of", "json", path],
      ].flat(),
    );

    const {
      streams: [stream],
      format: { duration },
    } = yield* decodeVideo(stdout).pipe(Effect.mapError(damaged));

    const hdr = HDR_TRANSFERS.has(stream.color_transfer ?? "");
    const saysPrimaries = (stream.color_primaries ?? "unknown") !== "unknown";

    // ffmpeg turns a video itself, by the matrix its rotation comes from.
    const { blur, partial } = yield* draw(
      {
        path,
        input: ["-f", demuxer],
        strict: STOP_AT_FAULTS,
        // HDR is in BT.2020. Taking its matrix for granted gets a colour slightly wrong at worst,
        // where the filters refuse many a matrix a file may name, and one it leaves out.
        before: hdr
          ? [
              "setparams=colorspace=bt2020nc",
              ...(saysPrimaries ? [] : ["setparams=color_primaries=bt2020"]),
            ]
          : [],
        after: hdr ? ["format=yuv444p10le", TONE_MAP] : [],
      },
      work,
    );

    const rotation =
      stream.side_data_list?.find((data) => data.rotation !== undefined)?.rotation ?? 0;

    const width = Math.max(1, Math.round(stream.width * pixelAspect(stream.sample_aspect_ratio)));

    return {
      kind: "video",
      partial,
      blur,
      durationMs:
        duration === undefined || duration < 0
          ? null
          : Milliseconds.make(Math.round(duration * 1000)),
      ...(Math.abs(Math.round(rotation)) % 180 === 90
        ? { width: stream.height, height: width }
        : { width, height: stream.height }),
    } as const;
  });

  const drawPhoto = Effect.fnUntraced(function* (
    { path, format, orientation, pixels }: PhotoMetadata,
    work: (name: string) => string,
  ) {
    if (format.type === "video") return yield* drawVideo(path, format.demuxer, work);

    if (format.type === "raw") {
      const embedded = yield* embeddedJpeg(path, work);

      return yield* drawStill(stillPicture(embedded, PLAIN_JPEG, orientation), orientation, work);
    }

    if (pixels !== null && pixels > MAX_PIXELS) {
      return yield* new Unreadable({ problem: "too-large", cause: null });
    }

    if (format.type === "heif") return yield* drawHeif(path, work);

    const still = stillPicture(path, format, orientation);
    const picture = format.demuxer === "webp_pipe" ? yield* webpPicture(still, work) : still;

    return yield* drawStill(picture, orientation, work);
  });

  const derive = Effect.fn("PhotoFiles.derive")(function* (
    photo: PhotoMetadata,
    folder: string,
  ): Effect.fn.Return<Photo, PhotoUnreadable | PhotoWorkFailed> {
    const target = paths.resolve(folder);

    return yield* Effect.gen(function* () {
      yield* fs.makeDirectory(target, { recursive: true }).pipe(Effect.mapError(cannotWrite));

      // Inside the target, so the finished files move into place without being copied.
      const scratch = yield* fs
        .makeTempDirectoryScoped({ directory: target, prefix: ".work-" })
        .pipe(Effect.mapError(cannotWrite));

      const work = (name: string) => `${scratch}/${name}`;
      const drawn = yield* drawPhoto(photo, work).pipe(withinLimit);
      const preview = paths.join(target, DRAWN.preview);
      const thumb = paths.join(target, DRAWN.thumb);

      yield* Effect.all([
        fs.rename(work(DRAWN.preview), preview),
        fs.rename(work(DRAWN.thumb), thumb),
      ]).pipe(Effect.mapError(cannotWrite));

      const { takenAt, takenOffset, takenFrom, camera, position, liveId } = photo;

      return {
        ...drawn,
        takenAt,
        takenOffset,
        takenFrom,
        camera,
        position,
        liveId,
        preview,
        thumb,
      };
    }).pipe(
      Effect.scoped,
      Effect.catchTag("Unreadable", (error) =>
        unreadable(photo.path)(error).pipe(Effect.flatMap(Effect.fail)),
      ),
    );
  });

  return Service.of({ read, derive });
});

/** Photo files over the media tools. */
export const layer: Layer.Layer<
  Service,
  never,
  MediaConfig.Service | MediaTools.Service | FileSystem.FileSystem | Path.Path
> = Layer.effect(Service, make);
