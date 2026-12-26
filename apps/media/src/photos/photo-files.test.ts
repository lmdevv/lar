import { NodeServices } from "@effect/platform-node";
import { describe, expect, layer } from "@effect/vitest";
import { EpochMillis } from "@lar-media/contracts/units";
import { Context, Effect, FileSystem, Layer, Result } from "effect";
import { thumbHashToAverageRGBA } from "thumbhash";

import * as MediaTools from "../media/media-tools.ts";
import { decodeRgba, jpegProfile } from "../music/testing/cover-images.ts";
import { copyBytes } from "../testing/byte-copies.ts";
import { testConfigLayer } from "../testing/test-config.ts";
import * as PhotoFiles from "./photo-files.ts";
import {
  appleMakerNote,
  cornerPicture,
  cornerVideo,
  cutOff,
  exiftoolIn,
  h263WithBrokenHeader,
  heif,
  heifInSpace,
  heifSaysPrimaries,
  heifWithLastPrimary,
  hugePicture,
  jpegWithBrokenExif,
  jpegWithProfile,
  photoToolsAvailable,
  pngWithBomb,
  rawWith,
  redHlgVideo,
  setBrand,
  shown,
  tag,
  tagsIn,
  TILE_FAULTS,
  tiffWithMake,
  UPRIGHT_CORNERS,
  webp,
  webpWithSmallFrame,
} from "./testing/photo-fixtures.ts";

const available = await photoToolsAvailable();

const COVERS = `${import.meta.dirname}/../testing/fixtures/covers`;

const ADOBE_RGB = `${COVERS}/adobe-rgb.jpg`;

/** A lime disc on magenta that is fully transparent. */
const TRANSPARENT = `${COVERS}/transparent.png`;

const MODIFIED = EpochMillis.make(Date.UTC(2020, 0, 2, 3, 4, 5));

/** Each test runs real tools, several times. */
const TIMEOUT = 60_000;

/** Runs the real tools that make or look at a file. */
const made = <A>(work: () => Promise<A>): Effect.Effect<A> => Effect.promise(work);

/** A corner picture of 1600x1200 in two formats, which tests copy or convert, and a folder. */
class Samples extends Context.Service<
  Samples,
  { readonly root: string; readonly png: string; readonly jpeg: string }
>()("test/PhotoSamples") {}

const samplesLayer = Layer.effect(
  Samples,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "media-photos-" });
    const [png, jpeg] = [`${root}/corners.png`, `${root}/corners.jpg`];

    yield* made(() =>
      Promise.all([cornerPicture(png, 1600, 1200), cornerPicture(jpeg, 1600, 1200)]),
    );

    return Samples.of({ root, png, jpeg });
  }),
);

/** The photo service over the tools this test runs on, or with other `settings`. */
const photosLayer = (settings: Readonly<Record<string, string>> = {}) =>
  PhotoFiles.layer.pipe(
    Layer.provide(MediaTools.layer),
    Layer.provide(
      testConfigLayer({
        FFMPEG_PATH: process.env["FFMPEG_PATH"] ?? "ffmpeg",
        FFPROBE_PATH: process.env["FFPROBE_PATH"] ?? "ffprobe",
        ...settings,
      }),
    ),
  );

const testLayer = Layer.mergeAll(photosLayer(), samplesLayer).pipe(
  Layer.provideMerge(NodeServices.layer),
);

/** `name` in a new folder of its own, so tests share nothing. */
const inNewFolder = Effect.fnUntraced(function* (name: string) {
  const fs = yield* FileSystem.FileSystem;
  const { root } = yield* Samples;

  return `${yield* fs.makeTempDirectory({ directory: root, prefix: "case-" })}/${name}`;
});

const copyOf = Effect.fnUntraced(function* (source: string, name: string) {
  const path = yield* inNewFolder(name);

  yield* copyBytes(source, path);

  return path;
});

/** The metadata of the one file at `path`, which the person knows by `name`. */
const metadataOf = Effect.fnUntraced(function* (path: string, name?: string) {
  const { read } = yield* PhotoFiles.Service;

  const [answer] = yield* read([
    name === undefined ? { path, modifiedAt: MODIFIED } : { path, name, modifiedAt: MODIFIED },
  ]);

  return answer === undefined ? yield* Effect.die("no answer") : yield* Effect.fromResult(answer);
});

/** Reads and derives the file at `path`, into a folder beside it unless told another. */
const photoOf = Effect.fnUntraced(function* (path: string, folder: string = `${path}.derived`) {
  const { derive } = yield* PhotoFiles.Service;

  return yield* derive(yield* metadataOf(path), folder);
});

/** Why the file at `path` cannot be read or derived. */
const problemOf = (path: string) => photoOf(path).pipe(Effect.flip);

/** What a photo's written preview and thumbnail show. */
const drawnOf = (photo: PhotoFiles.Photo) =>
  made(() => Promise.all([shown(photo.preview), shown(photo.thumb)]));

/** The red, green, and blue of the first pixel of the picture at `path`. */
const firstPixel = (path: string) =>
  made(async () => [...(await decodeRgba(path, true)).data.subarray(0, 3)]);

/** A time as the clock where it was taken showed it, `month` from 1. */
const clock = (date: string): number => Date.parse(`${date}Z`);

/** The tags of a JPEG's own structure, which every JPEG has. */
const BARE_JPEG = [
  "Composite:ImageSize",
  "Composite:Megapixels",
  "File:BitsPerSample",
  "File:ColorComponents",
  "File:EncodingProcess",
  "File:FileType",
  "File:FileTypeExtension",
  "File:ImageHeight",
  "File:ImageWidth",
  "File:MIMEType",
  "File:YCbCrSubSampling",
  "JFIF:JFIFVersion",
  "JFIF:ResolutionUnit",
  "JFIF:XResolution",
  "JFIF:YResolution",
];

describe.skipIf(!available).concurrent("photo files", () => {
  layer(testLayer, { excludeTestServices: true, timeout: TIMEOUT })((it) => {
    // Where each corner of an upright picture goes when the file says to turn it, by EXIF's number.
    it.effect.each([
      [1, ["red", "lime", "blue", "yellow"]],
      [2, ["lime", "red", "yellow", "blue"]],
      [3, ["yellow", "blue", "lime", "red"]],
      [4, ["blue", "yellow", "red", "lime"]],
      [5, ["red", "blue", "lime", "yellow"]],
      [6, ["blue", "red", "yellow", "lime"]],
      [7, ["yellow", "lime", "blue", "red"]],
      [8, ["lime", "yellow", "red", "blue"]],
    ] as const)(
      "shows a JPEG of EXIF orientation %s upright",
      Effect.fnUntraced(function* ([turn, corners]) {
        const { jpeg } = yield* Samples;
        const path = yield* copyOf(jpeg, "photo.jpg");

        yield* made(() => tag(path, [`-Orientation#=${String(turn)}`]));
        const photo = yield* photoOf(path);
        const sideways = turn > 4;

        expect(photo).toMatchObject({
          kind: "image",
          partial: false,
          width: sideways ? 1200 : 1600,
          height: sideways ? 1600 : 1200,
          durationMs: null,
        });
        expect(yield* drawnOf(photo)).toEqual([
          { width: sideways ? 1080 : 1440, height: sideways ? 1440 : 1080, corners },
          { width: sideways ? 300 : 400, height: sideways ? 400 : 300, corners },
        ]);
      }),
      TIMEOUT,
    );

    it.effect.each(["jpg", "heic"])(
      "keeps the colour profile of a wide-gamut %s",
      Effect.fnUntraced(function* (extension) {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* copyOf(ADOBE_RGB, "photo.jpg");
        const profile = jpegProfile(yield* fs.readFile(path));
        const file = extension === "jpg" ? path : `${path}.heic`;

        if (extension === "heic") yield* made(() => heif(path, file));
        const photo = yield* photoOf(file);

        expect(profile.length).toBeGreaterThan(128);
        expect(jpegProfile(yield* fs.readFile(photo.preview))).toEqual(profile);
        expect(jpegProfile(yield* fs.readFile(photo.thumb))).toEqual(profile);
      }),
      TIMEOUT,
    );

    // The picture lies on its side in the file, in 512-pixel tiles, and the file turns it back.
    it.effect.each(["heic", "avif"])(
      "shows every tile of a rotated %s, upright",
      Effect.fnUntraced(function* (extension) {
        const { png } = yield* Samples;
        const path = yield* inNewFolder(`photo.${extension}`);

        yield* made(() => heif(png, path, ["--cut-tiles", "512", "--rotate-cw", "90"]));
        const photo = yield* photoOf(path);

        expect(photo).toMatchObject({ kind: "image", partial: false, width: 1200, height: 1600 });
        expect(yield* made(() => shown(photo.preview))).toEqual({
          width: 1080,
          height: 1440,
          corners: ["blue", "red", "yellow", "lime"],
        });
      }),
      TIMEOUT,
    );

    it.effect(
      "shows the primary picture of a HEIC that holds several",
      Effect.fnUntraced(function* () {
        const { png } = yield* Samples;
        const path = yield* inNewFolder("burst.heic");

        yield* made(() => cornerPicture(`${path}.png`, 320, 240));
        yield* made(() => heifWithLastPrimary([`${path}.png`, png], path));
        const photo = yield* photoOf(path);

        expect(photo).toMatchObject({ width: 1600, height: 1200 });
        expect(yield* made(() => shown(photo.preview))).toMatchObject({ corners: UPRIGHT_CORNERS });
      }),
      TIMEOUT,
    );

    it.effect(
      "puts a transparent PNG on white, whatever colour is under it",
      Effect.fnUntraced(function* () {
        const photo = yield* photoOf(yield* copyOf(TRANSPARENT, "disc.png"));
        const average = thumbHashToAverageRGBA(photo.blur);

        expect(yield* made(() => shown(photo.preview))).toEqual({
          width: 320,
          height: 320,
          corners: ["white", "white", "white", "white"],
        });
        expect(average.a).toBe(1);
        expect(average.g).toBeGreaterThan(average.b);
      }),
      TIMEOUT,
    );

    it.effect.each(["heic", "avif"])(
      "puts a transparent %s on white",
      Effect.fnUntraced(function* (extension) {
        const path = yield* inNewFolder(`disc.${extension}`);

        yield* made(() => heif(TRANSPARENT, path));
        const { preview } = yield* photoOf(path);

        expect(yield* made(() => shown(preview))).toMatchObject({
          corners: ["white", "white", "white", "white"],
        });
      }),
      TIMEOUT,
    );

    it.effect.each(["heic", "avif"])(
      "shows a %s in Display P3 without a profile in its own colours",
      Effect.fnUntraced(function* (extension) {
        const path = yield* inNewFolder(`photo.${extension}`);

        yield* made(() => heifInSpace(path, "p3", "0xe03020"));
        const [red = 0, green = 0, blue = 0] = yield* firstPixel((yield* photoOf(path)).preview);

        expect(Math.abs(red - 0xe0)).toBeLessThan(5);
        expect(Math.abs(green - 0x30)).toBeLessThan(5);
        expect(Math.abs(blue - 0x20)).toBeLessThan(5);
      }),
      TIMEOUT,
    );

    // Drawn as if it were SDR, white of either kind is a grey and red is a pale brown.
    it.effect.each([
      ["pq", "heic"],
      ["hlg", "heic"],
      ["pq", "avif"],
      ["hlg", "avif"],
    ] as const)(
      "shows an HDR photo of kind %s in a %s by the colours of an SDR screen",
      Effect.fnUntraced(function* ([space, extension]) {
        const [white, red] = [
          yield* inNewFolder(`white.${extension}`),
          yield* inNewFolder(`red.${extension}`),
        ];

        yield* made(() =>
          Promise.all([heifInSpace(white, space, "white"), heifInSpace(red, space, "0xff0000")]),
        );
        const light = yield* firstPixel((yield* photoOf(white)).preview);
        const [strong = 0, ...weak] = yield* firstPixel((yield* photoOf(red)).preview);

        expect(Math.min(...light)).toBeGreaterThan(180);
        expect(Math.max(...light) - Math.min(...light)).toBeLessThan(5);
        expect(strong).toBeGreaterThan(150);
        expect(Math.max(...weak)).toBeLessThan(30);
      }),
      TIMEOUT,
    );

    it.effect(
      "refuses a HEIC that lists more than 64 pictures",
      Effect.fnUntraced(function* () {
        const { png } = yield* Samples;
        const [many, most] = [yield* inNewFolder("many.heic"), yield* inNewFolder("most.heic")];
        const small = `${many}.png`;

        yield* made(() => cornerPicture(small, 64, 48));
        yield* made(() =>
          Promise.all([
            heifWithLastPrimary(
              Array.from({ length: 65 }, () => small),
              many,
            ),
            heifWithLastPrimary([...Array.from({ length: 63 }, () => small), png], most),
          ]),
        );
        expect(yield* problemOf(many)).toMatchObject({ path: many, problem: "too-large" });
        expect(yield* photoOf(most)).toMatchObject({ width: 1600, height: 1200 });
      }),
      TIMEOUT,
    );

    // A profile over 1 MiB would make each thumbnail that large, and one that is not of RGB does
    // not describe the preview, which is.
    it.effect.each([
      ["over 1 MiB", 1024 * 1024 + 1, "RGB "],
      ["of CMYK", 3000, "CMYK"],
      ["of grey", 3000, "GRAY"],
    ] as const)(
      "leaves out a colour profile %s",
      Effect.fnUntraced(function* ([, size, space]) {
        const fs = yield* FileSystem.FileSystem;
        const { jpeg } = yield* Samples;
        const path = yield* inNewFolder("photo.jpg");

        yield* made(() => jpegWithProfile(jpeg, path, size, space));
        const photo = yield* photoOf(path);

        expect(jpegProfile(yield* fs.readFile(path))).toHaveLength(size);

        for (const file of [photo.preview, photo.thumb]) {
          const written = yield* fs.readFile(file);

          expect(jpegProfile(written)).toHaveLength(0);
          expect(written.length).toBeLessThan(100_000);
          expect(yield* made(() => shown(file))).toMatchObject({ corners: UPRIGHT_CORNERS });
        }
      }),
      TIMEOUT,
    );

    // exiftool calls these WEBP, WEBP (lossless), Extended WEBP, and Extended WEBP (lossless).
    it.effect.each([
      ["lossy", {}, []],
      ["lossless", { lossless: true }, []],
      ["lossy, with metadata", {}, ["-XMP:Creator=Someone"]],
      ["lossless, with metadata", { lossless: true }, ["-XMP:Creator=Someone"]],
      ["animated", { animated: true }, []],
      ["animated and lossless", { animated: true, lossless: true }, []],
    ] as const)(
      "shows a WebP: %s",
      Effect.fnUntraced(function* ([, options, tags]) {
        const { png } = yield* Samples;
        const path = yield* inNewFolder("photo.webp");

        yield* made(() => webp(png, path, options));

        if (tags.length > 0) yield* made(() => tag(path, tags));
        const photo = yield* photoOf(path);

        expect(photo).toMatchObject({ kind: "image", partial: false, width: 1600, height: 1200 });
        expect(yield* made(() => shown(photo.preview))).toMatchObject({ corners: UPRIGHT_CORNERS });
      }),
      TIMEOUT,
    );

    it.effect.each([
      {},
      { animated: true },
      { lossless: true },
      { animated: true, lossless: true },
    ])(
      "puts a transparent WebP on white: %j",
      Effect.fnUntraced(function* (options) {
        const path = yield* inNewFolder("disc.webp");

        yield* made(() => webp(TRANSPARENT, path, options));
        expect(yield* made(async () => (await tagsIn(path)).length)).toBeGreaterThan(0);
        expect(
          yield* photoOf(path).pipe(Effect.flatMap(({ preview }) => made(() => shown(preview)))),
        ).toMatchObject({ width: 320, corners: ["white", "white", "white", "white"] });
      }),
      TIMEOUT,
    );

    it.effect(
      "shows the first frame of an animated WebP where it lies, on white",
      Effect.fnUntraced(function* () {
        const path = yield* inNewFolder("photo.webp");

        yield* made(() => cornerPicture(`${path}.png`, 320, 240));
        yield* made(() => webp(`${path}.png`, `${path}.webp`));
        yield* made(() =>
          webpWithSmallFrame(`${path}.webp`, path, { width: 640, height: 480, x: 320, y: 240 }),
        );
        const photo = yield* photoOf(path);

        expect(photo).toMatchObject({ width: 640, height: 480, partial: false });
        expect(yield* made(() => shown(photo.preview))).toEqual({
          width: 640,
          height: 480,
          corners: ["white", "white", "white", "yellow"],
        });
      }),
      TIMEOUT,
    );

    // Past the right edge, past the bottom, and past the end the file says it has.
    it.effect.each([
      [{ width: 640, height: 480, x: 322, y: 240 }, 0],
      [{ width: 640, height: 480, x: 320, y: 242 }, 0],
      [{ width: 640, height: 480, x: 320, y: 240 }, 2],
    ] as const)(
      "calls an animated WebP damaged whose first frame reaches too far: %j, %i",
      Effect.fnUntraced(function* ([place, missing]) {
        const path = yield* inNewFolder("photo.webp");

        yield* made(() => cornerPicture(`${path}.png`, 320, 240));
        yield* made(() => webp(`${path}.png`, `${path}.webp`));
        yield* made(() => webpWithSmallFrame(`${path}.webp`, path, place, missing));
        expect(yield* problemOf(path)).toMatchObject({ problem: "damaged" });
      }),
      TIMEOUT,
    );

    // exiftool names a HEIC or AVIF by its main brand, and calls the brands it does not know MP4.
    it.effect.each([
      [
        "heic",
        ["--cut-tiles", "512"],
        ["heic", "heix", "heim", "heis", "hevc", "hevm", "hevs", "mif1", "mif2", "msf1"],
      ],
      ["avif", ["--cut-tiles", "512"], ["avif", "avis", "avio", "miaf"]],
      // A sequence, which heif-enc gives this brand itself.
      ["heic", ["-S", "-b", "10"], ["hevx"]],
    ] as const)(
      "shows all of a %s made with %j, of any brand",
      Effect.fnUntraced(function* ([extension, options, brands]) {
        const { png } = yield* Samples;
        const path = yield* inNewFolder(`photo.${extension}`);

        yield* made(() => heif(png, path, options));

        for (const brand of brands) {
          yield* made(() => setBrand(path, brand));
          const photo = yield* photoOf(path);

          expect({ brand, ...photo }).toMatchObject({ brand, kind: "image", width: 1600 });
          expect(yield* made(() => shown(photo.preview))).toMatchObject({
            corners: UPRIGHT_CORNERS,
          });
        }
      }),
      TIMEOUT,
    );

    it.effect.each(["mp4", "mov", "m4v", "3gp", "3g2", "mkv", "webm"])(
      "shows a %s",
      Effect.fnUntraced(function* (extension) {
        const path = yield* inNewFolder(`video.${extension}`);

        yield* made(() =>
          cornerVideo(path, { output: extension === "webm" ? ["-c:v", "libvpx-vp9"] : [] }),
        );
        const photo = yield* photoOf(path);

        expect(photo).toMatchObject({ kind: "video", partial: false, width: 640, height: 360 });
        expect(yield* made(() => shown(photo.preview))).toMatchObject({ corners: UPRIGHT_CORNERS });
      }),
      TIMEOUT,
    );

    // Android writes the first of these for a video with a picture beside it.
    it.effect.each(["mp42", "mp41", "isom", "iso6", "avc1"])(
      "shows an MP4 of main brand %s as a video, though it lists a picture's brands",
      Effect.fnUntraced(function* (brand) {
        const path = yield* inNewFolder("video.mp4");

        yield* made(() => cornerVideo(path));
        yield* made(() => setBrand(path, brand, ["mif1", "heic"]));
        expect(yield* photoOf(path)).toMatchObject({ kind: "video", width: 640, height: 360 });
      }),
      TIMEOUT,
    );

    it.effect.each(["png", "apng", "gif", "tif", "jpg", "jps"])(
      "shows a %s",
      Effect.fnUntraced(function* (extension) {
        const path = yield* inNewFolder(`photo.${extension}`);
        const source = `${path}.${extension === "jps" ? "jpg" : extension}`;

        yield* made(() => cornerPicture(source, 1600, 1200));
        yield* copyBytes(source, path);
        const photo = yield* photoOf(path);

        expect(photo).toMatchObject({ kind: "image", partial: false, width: 1600, height: 1200 });
        expect(yield* made(() => shown(photo.preview))).toMatchObject({ corners: UPRIGHT_CORNERS });
      }),
      TIMEOUT,
    );

    it.effect(
      "never enlarges a small picture, and never shrinks a thin one to nothing",
      Effect.fnUntraced(function* () {
        const [small, thin] = [yield* inNewFolder("small.png"), yield* inNewFolder("thin.png")];

        yield* made(() =>
          Promise.all([cornerPicture(small, 64, 48), cornerPicture(thin, 6000, 2)]),
        );
        const [first, second] = [yield* photoOf(small), yield* photoOf(thin)];

        expect(first).toMatchObject({ width: 64, height: 48 });
        expect(yield* drawnOf(first)).toMatchObject([
          { width: 64, height: 48 },
          { width: 64, height: 48 },
        ]);
        expect(second).toMatchObject({ width: 6000, height: 2 });
        expect(yield* drawnOf(second)).toMatchObject([
          { width: 1440, height: 1 },
          { width: 400, height: 1 },
        ]);
      }),
      TIMEOUT,
    );

    it.effect(
      "makes a blur of about 25 bytes that has the picture's average colour",
      Effect.fnUntraced(function* () {
        const { jpeg } = yield* Samples;
        const { blur } = yield* photoOf(jpeg, yield* inNewFolder("derived"));
        const { r, g, b, a } = thumbHashToAverageRGBA(blur);

        expect(blur.length).toBeGreaterThan(10);
        expect(blur.length).toBeLessThan(40);
        expect(a).toBe(1);
        // Red, lime, blue, and yellow in equal parts.
        expect(Math.abs(r - 0.5)).toBeLessThan(0.1);
        expect(Math.abs(g - 0.5)).toBeLessThan(0.1);
        expect(Math.abs(b - 0.25)).toBeLessThan(0.1);
      }),
      TIMEOUT,
    );

    it.effect(
      "shows the largest JPEG in a RAW file, turned as the RAW file says",
      Effect.fnUntraced(function* () {
        const { jpeg } = yield* Samples;
        const path = yield* inNewFolder("photo.dng");

        yield* made(() => cornerPicture(`${path}.jpg`, 160, 120));
        yield* made(() => rawWith(path, [`${path}.jpg`, jpeg], 6));
        const photo = yield* photoOf(path);

        expect(photo).toMatchObject({
          kind: "image",
          partial: false,
          width: 1200,
          height: 1600,
          camera: { make: "Lar", model: null, lens: null },
        });
        expect(yield* made(() => shown(photo.preview))).toMatchObject({
          corners: ["blue", "red", "yellow", "lime"],
        });
      }),
      TIMEOUT,
    );

    // Nikon's Z cameras since the Z8 write a NEF that exiftool calls an NRW.
    it.effect.each(["dng", "nef"] as const)(
      "takes the JPEG of a %s with the most pixels, not the most bytes",
      Effect.fnUntraced(function* (layout) {
        const fs = yield* FileSystem.FileSystem;
        const { jpeg } = yield* Samples;
        const path = yield* inNewFolder(`photo.${layout}`);
        const small = `${path}.jpg`;

        yield* made(() => cornerPicture(small, 160, 120));
        yield* fs.writeFile(small, new Uint8Array(100_000), { flag: "a" });
        yield* made(() => rawWith(path, [jpeg, small], 1, layout));
        expect(yield* photoOf(path)).toMatchObject({ width: 1600, height: 1200, partial: false });
      }),
      TIMEOUT,
    );

    it.effect(
      "says when a RAW file has no JPEG in it",
      Effect.fnUntraced(function* () {
        const path = yield* inNewFolder("photo.dng");

        yield* made(() => rawWith(path, [], 1));
        const problem = yield* problemOf(path);

        expect(problem).toBeInstanceOf(PhotoFiles.PhotoUnreadable);
        expect(problem).toMatchObject({ path, problem: "no-preview" });
      }),
      TIMEOUT,
    );

    it.effect(
      "shows a portrait phone video upright, with its displayed size and length",
      Effect.fnUntraced(function* () {
        const path = yield* inNewFolder("video.mov");

        yield* made(() => cornerVideo(path, { input: ["-display_rotation", "270"] }));
        const photo = yield* photoOf(path);

        expect(photo).toMatchObject({
          kind: "video",
          partial: false,
          width: 360,
          height: 640,
          durationMs: 1000,
        });
        expect(yield* made(() => shown(photo.preview))).toEqual({
          width: 360,
          height: 640,
          corners: ["blue", "red", "yellow", "lime"],
        });
      }),
      TIMEOUT,
    );

    it.effect(
      "gives a video of oblong pixels the size it is shown at",
      Effect.fnUntraced(function* () {
        const path = yield* inNewFolder("video.mkv");

        yield* made(() => cornerVideo(path, { output: ["-aspect", "4:3"] }));
        const photo = yield* photoOf(path);

        expect(photo).toMatchObject({ kind: "video", width: 480, height: 360, durationMs: 1000 });
        expect(yield* made(() => shown(photo.preview))).toMatchObject({ width: 480, height: 360 });
      }),
      TIMEOUT,
    );

    it.effect.each([
      {},
      { primaries: "unknown" },
      { matrix: "unknown" },
      { primaries: "unknown", matrix: "unknown" },
      { matrix: "bt2020c" },
      { matrix: "ictcp" },
      { matrix: "ycgco" },
      { matrix: "gbr" },
      { matrix: "chroma-derived-nc" },
    ])(
      "shows an HDR video's red as red, whatever it says: %j",
      Effect.fnUntraced(function* (words) {
        const path = yield* inNewFolder("video.mp4");

        yield* made(() => redHlgVideo(path, words));
        const { preview } = yield* photoOf(path);
        const [red = 0, green = 0, blue = 0] = yield* firstPixel(preview);

        expect(red).toBeGreaterThan(150);
        expect(Math.max(green, blue)).toBeLessThan(30);
      }),
      TIMEOUT,
    );

    it.effect(
      "keeps the clock and the offset where a photo was taken",
      Effect.fnUntraced(function* () {
        const { jpeg } = yield* Samples;
        const path = yield* copyOf(jpeg, "IMG_20200101_000000.jpg");

        yield* made(() =>
          tag(path, [
            "-DateTimeOriginal=2024:07:14 18:30:05",
            "-SubSecTimeOriginal=25",
            "-OffsetTimeOriginal=+09:00",
            "-Make=Lar",
            "-Model=5",
            "-LensModel=----",
          ]),
        );
        expect(yield* metadataOf(path)).toMatchObject({
          takenAt: clock("2024-07-14T18:30:05.250"),
          takenOffset: 540,
          takenFrom: "exif",
          camera: { make: "Lar", model: "5", lens: null },
          position: null,
          liveId: null,
        });
      }),
      TIMEOUT,
    );

    it.effect.each([
      ["-03:30", -210],
      ["", null],
    ] as const)(
      "reads the offset %j without moving the clock",
      Effect.fnUntraced(function* ([zone, takenOffset]) {
        const { jpeg } = yield* Samples;
        const path = yield* copyOf(jpeg, "photo.jpg");

        yield* made(() =>
          tag(path, ["-DateTimeOriginal=2024:07:14 18:30:05", `-OffsetTimeOriginal=${zone}`]),
        );
        expect(yield* metadataOf(path)).toMatchObject({
          takenAt: clock("2024-07-14T18:30:05"),
          takenOffset,
          takenFrom: "exif",
        });
      }),
      TIMEOUT,
    );

    it.effect.each([
      ["-0330", -210],
      ["+0900", 540],
      ["Z", 0],
    ] as const)(
      "reads the offset %j, which exiftool leaves out of the date",
      Effect.fnUntraced(function* ([zone, takenOffset]) {
        const { jpeg } = yield* Samples;
        const [original, digitized] = [yield* copyOf(jpeg, "a.jpg"), yield* copyOf(jpeg, "b.jpg")];

        yield* made(() =>
          Promise.all([
            tag(original, [
              "-DateTimeOriginal=2024:07:14 18:30:05",
              "-SubSecTimeOriginal=25",
              `-OffsetTimeOriginal#=${zone}`,
            ]),
            tag(digitized, [
              "-EXIF:CreateDate=2024:07:14 18:30:05",
              `-OffsetTimeDigitized#=${zone}`,
            ]),
          ]),
        );
        expect(yield* metadataOf(original)).toMatchObject({
          takenAt: clock("2024-07-14T18:30:05.250"),
          takenOffset,
        });
        expect(yield* metadataOf(digitized)).toMatchObject({
          takenAt: clock("2024-07-14T18:30:05"),
          takenOffset,
        });
      }),
      TIMEOUT,
    );

    // JSON has no way to write the first as a number, and the others would come back changed.
    it.effect.each(["1E999", "1E3", "1.50", "007", "True"])(
      "reads the camera model %j as it is written",
      Effect.fnUntraced(function* (model) {
        const { jpeg } = yield* Samples;
        const path = yield* copyOf(jpeg, "photo.jpg");

        yield* made(() =>
          tag(path, [
            `-Model=${model}`,
            `-Make=${model}`,
            `-LensModel=${model}`,
            "-DateTimeOriginal=2024:07:14 18:30:05",
          ]),
        );
        expect(yield* metadataOf(path)).toMatchObject({
          takenAt: clock("2024-07-14T18:30:05"),
          camera: { make: model, model, lens: model },
        });
      }),
      TIMEOUT,
    );

    // exiftool writes a text as it is with `#`.
    it.effect.each([
      "-EXIF:DateTimeOriginal#=1E999",
      "-EXIF:OffsetTimeOriginal#=1E999",
      "-XMP:GPSLatitude#=1E999",
    ])(
      "loses no photo to a tag it cannot read: %s",
      Effect.fnUntraced(function* (unreadable) {
        const { jpeg } = yield* Samples;
        const path = yield* copyOf(jpeg, "IMG_20240714_183005.jpg");

        yield* made(() => tag(path, [unreadable, "-Make=Lar"]));
        expect(yield* photoOf(path)).toMatchObject({
          takenAt: clock("2024-07-14T18:30:05"),
          camera: { make: "Lar" },
          position: null,
        });
      }),
      TIMEOUT,
    );

    it.effect.each([
      ["33.5 S, 70.25 W", { lat: -33.5, lng: -70.25 }],
      ["33.5 N, 70.25 E", { lat: 33.5, lng: 70.25 }],
      // What a camera without a fix writes.
      ["0 N, 0 E", null],
    ] as const)(
      "reads the position %s",
      Effect.fnUntraced(function* ([place, position]) {
        const { jpeg } = yield* Samples;
        const path = yield* copyOf(jpeg, "photo.jpg");

        yield* made(() => tag(path, [`-GPSPosition=${place}`]));
        expect(yield* metadataOf(path)).toMatchObject({ position });
      }),
      TIMEOUT,
    );

    it.effect.each([
      [["-EXIF:GPSLatitudeRef#=s", "-EXIF:GPSLongitudeRef#=w"], { lat: -33.5, lng: -70.25 }],
      [["-EXIF:GPSLatitudeRef#=?", "-EXIF:GPSLongitudeRef#=?"], null],
      [["-EXIF:GPSLatitudeRef#=N"], null],
      [[], null],
      [["-XMP:GPSLatitude=33.5 S", "-XMP:GPSLongitude=70.25 W"], { lat: -33.5, lng: -70.25 }],
    ] as const)(
      "gives no position from EXIF of an unknown hemisphere: %j",
      Effect.fnUntraced(function* ([others, position]) {
        const { jpeg } = yield* Samples;
        const path = yield* copyOf(jpeg, "photo.jpg");

        yield* made(() =>
          tag(path, ["-EXIF:GPSLatitude#=33.5", "-EXIF:GPSLongitude#=70.25", ...others]),
        );
        expect(yield* metadataOf(path)).toMatchObject({ position });
      }),
      TIMEOUT,
    );

    it.effect(
      "reads a position that only XMP holds, by its sign",
      Effect.fnUntraced(function* () {
        const { jpeg } = yield* Samples;
        const path = yield* copyOf(jpeg, "photo.jpg");

        yield* made(() => tag(path, ["-XMP:GPSLatitude=33.5 S", "-XMP:GPSLongitude=70.25 W"]));
        expect(yield* metadataOf(path)).toMatchObject({ position: { lat: -33.5, lng: -70.25 } });
      }),
      TIMEOUT,
    );

    it.effect(
      "takes the date in the name of a file that holds none, then its modification time",
      Effect.fnUntraced(function* () {
        const { jpeg } = yield* Samples;
        const path = yield* copyOf(jpeg, "IMG_20240714_183005.jpg");
        const nothing = { takenOffset: null, camera: null, position: null, liveId: null };

        expect(yield* metadataOf(path)).toMatchObject({
          ...nothing,
          takenAt: clock("2024-07-14T18:30:05"),
          takenFrom: "filename",
        });
        expect(yield* metadataOf(path, "holiday.jpg")).toMatchObject({
          ...nothing,
          takenAt: MODIFIED,
          takenFrom: "modified",
        });
      }),
      TIMEOUT,
    );

    // exiftool writes any text as it is with `#`.
    it.effect.each([
      "2024:13:45 99:99:99",
      "0000:00:00 00:00:00",
      "not a date at all!!",
      "1899:12:31 23:59:59",
      "2099:07:14 18:30:05",
    ])(
      "passes over the EXIF date %j",
      Effect.fnUntraced(function* (date) {
        const { jpeg } = yield* Samples;
        const path = yield* copyOf(jpeg, "IMG_20240714_183005.jpg");

        yield* made(() => tag(path, [`-DateTimeOriginal#=${date}`]));
        expect(yield* made(() => tagsIn(path))).toContain("EXIF:ExifIFD:DateTimeOriginal");
        expect(yield* metadataOf(path)).toMatchObject({
          takenAt: clock("2024-07-14T18:30:05"),
          takenFrom: "filename",
        });
      }),
      TIMEOUT,
    );

    it.effect(
      "tries every date a file holds before its name",
      Effect.fnUntraced(function* () {
        const { jpeg } = yield* Samples;
        const path = yield* copyOf(jpeg, "IMG_20240714_183005.jpg");

        yield* made(() =>
          tag(path, [
            "-EXIF:DateTimeOriginal=2099:01:01 00:00:00",
            "-XMP:DateTimeOriginal#=2023-02-03T04:05+02:00",
          ]),
        );
        expect(yield* metadataOf(path)).toMatchObject({
          takenAt: clock("2023-02-03T04:05:00"),
          takenOffset: 120,
          takenFrom: "exif",
        });
      }),
      TIMEOUT,
    );

    it.effect(
      "takes when a file says it was changed only when neither it nor its name says more",
      Effect.fnUntraced(function* () {
        const { jpeg } = yield* Samples;
        const [path, video] = [yield* copyOf(jpeg, "scan.jpg"), yield* inNewFolder("clip.mp4")];

        yield* made(() => cornerVideo(video));
        yield* made(() =>
          Promise.all([
            tag(path, ["-EXIF:ModifyDate=2004:07:14 18:30:05", "-EXIF:OffsetTime=-03:30"]),
            tag(video, ["-QuickTime:ModifyDate=2004:07:14 18:30:05"]),
          ]),
        );
        const changed = { takenAt: clock("2004-07-14T18:30:05"), takenFrom: "exif" };

        expect(yield* metadataOf(path)).toMatchObject({ ...changed, takenOffset: -210 });
        expect(yield* metadataOf(video)).toMatchObject({ ...changed, takenOffset: 0 });
        expect(yield* metadataOf(path, "IMG-20240714-WA0003.jpg")).toMatchObject({
          takenAt: clock("2024-07-14T00:00:00"),
          takenFrom: "filename",
        });
      }),
      TIMEOUT,
    );

    it.effect(
      "keeps a video date's own offset",
      Effect.fnUntraced(function* () {
        const [alone, both] = [yield* inNewFolder("a.mp4"), yield* inNewFolder("b.mp4")];
        const local = "-XMP:CreateDate=2024:07:14 18:30:05-03:30";

        yield* made(() => Promise.all([cornerVideo(alone), cornerVideo(both)]));
        yield* made(() =>
          Promise.all([
            tag(alone, [local]),
            tag(both, ["-QuickTime:CreateDate=2024:07:14 22:00:05", local]),
          ]),
        );

        for (const path of [alone, both]) {
          expect(yield* metadataOf(path)).toMatchObject({
            takenAt: clock("2024-07-14T18:30:05"),
            takenOffset: -210,
            takenFrom: "exif",
          });
        }
      }),
      TIMEOUT,
    );

    it.effect(
      "tells a Live Photo's picture and video by their shared id",
      Effect.fnUntraced(function* () {
        const { jpeg } = yield* Samples;
        const liveId = "11111111-2222-3333-4444-555555555555";
        const [picture, video] = [yield* copyOf(jpeg, "a.jpg"), yield* inNewFolder("a.mov")];
        const note = `${picture}.note`;

        yield* made(() => Promise.all([appleMakerNote(note, liveId), cornerVideo(video)]));
        yield* made(() => tag(picture, [`-MakerNoteApple<=${note}`]));

        yield* made(() =>
          tag(video, [
            `-Keys:ContentIdentifier=${liveId}`,
            "-Keys:CreationDate=2024:07:14 18:30:05+02:00",
            "-QuickTime:CreateDate=2024:07:14 16:30:05",
            "-Keys:GPSCoordinates=33.5 S, 70.25 W, 10",
          ]),
        );
        expect(yield* metadataOf(picture)).toMatchObject({ liveId });
        expect(yield* metadataOf(video)).toMatchObject({
          liveId,
          takenAt: clock("2024-07-14T18:30:05"),
          takenOffset: 120,
          takenFrom: "exif",
          position: { lat: -33.5, lng: -70.25 },
        });
      }),
      TIMEOUT,
    );

    it.effect(
      "takes a video's UTC date as UTC, unless its name tells the same moment by the local clock",
      Effect.fnUntraced(function* () {
        const path = yield* inNewFolder("video.mp4");

        yield* made(() => cornerVideo(path));
        yield* made(() => tag(path, ["-QuickTime:CreateDate=2024:07:14 23:30:05"]));

        const utc = { takenAt: clock("2024-07-14T23:30:05"), takenOffset: 0, takenFrom: "exif" };

        expect(yield* metadataOf(path)).toMatchObject(utc);
        expect(yield* metadataOf(path, "VID_20190101_120000.mp4")).toMatchObject(utc);
        expect(yield* metadataOf(path, "VID_20240714_183000.mp4")).toMatchObject({
          takenAt: clock("2024-07-14T18:30:00"),
          takenOffset: null,
          takenFrom: "filename",
        });
      }),
      TIMEOUT,
    );

    it.effect.each(["jpg", "heic", "dng"])(
      "leaves nothing of a %s but its colour profile in what other people see",
      Effect.fnUntraced(function* (extension) {
        const path = yield* inNewFolder(`photo.${extension}`);
        const source = yield* copyOf(ADOBE_RGB, "source.jpg");

        const secrets = [
          "-GPSPosition=33.5 S, 70.25 W",
          "-Make=Lar",
          "-Model=Secret",
          "-DateTimeOriginal=2024:07:14 18:30:05",
          "-XMP:Creator=Someone",
          "-XMP:GPSLatitude=33.5 S",
        ];

        // A comment, a place, and an embedded thumbnail too, in the ways only a JPEG holds them.
        yield* made(() =>
          tag(source, [
            ...secrets,
            "-Comment=secret",
            "-IPTC:City=Santiago",
            `-ThumbnailImage<=${ADOBE_RGB}`,
          ]),
        );

        if (extension === "jpg") yield* copyBytes(source, path);

        if (extension === "heic") yield* made(() => heif(source, path));

        if (extension === "dng") yield* made(() => rawWith(path, [source], 1));

        if (extension !== "jpg") yield* made(() => tag(path, secrets));
        const photo = yield* photoOf(path);

        expect(photo.position).toEqual({ lat: -33.5, lng: -70.25 });
        expect(yield* made(() => tagsIn(path))).toContain("EXIF:GPS:GPSLatitude");

        const written = yield* made(() => Promise.all([photo.preview, photo.thumb].map(tagsIn)));

        for (const tags of written) {
          expect(tags.some((name) => name.startsWith("ICC_Profile:"))).toBe(true);
          expect(tags.filter((name) => !name.startsWith("ICC_Profile:")).toSorted()).toEqual(
            BARE_JPEG,
          );
        }
      }),
      TIMEOUT,
    );

    it.effect.each([
      "-foo.jpg",
      "line\nbreak.jpg",
      "%d%t.jpg",
      "touch pwned |",
      "$(touch pwned).jpg",
      ' it\'s "quoted" \\ é😀.jpg',
      "concat:a|b.jpg",
    ])(
      "reads files named %j into a folder of that name",
      Effect.fnUntraced(function* (name) {
        const fs = yield* FileSystem.FileSystem;
        const { jpeg, png } = yield* Samples;
        const folder = yield* inNewFolder(name);

        yield* fs.makeDirectory(folder);

        const [plain, heic, raw] = [
          `${folder}/${name}`,
          `${folder}/h${name}`,
          `${folder}/r${name}`,
        ];

        yield* copyBytes(jpeg, plain);
        yield* made(() => Promise.all([heif(png, `${folder}/x.heic`), rawWith(raw, [jpeg], 1)]));
        yield* fs.rename(`${folder}/x.heic`, heic);

        for (const path of [plain, heic, raw]) {
          const photo = yield* photoOf(path, `${folder}/${name}.derived`);

          expect(photo.preview).toBe(`${folder}/${name}.derived/preview.jpg`);
          expect(yield* made(() => shown(photo.preview))).toMatchObject({
            corners: UPRIGHT_CORNERS,
          });
          expect((yield* fs.readDirectory(`${folder}/${name}.derived`)).toSorted()).toEqual([
            "preview.jpg",
            "thumb.jpg",
          ]);
        }
      }),
      TIMEOUT,
    );

    it.effect(
      "goes by what a file holds, not by its extension",
      Effect.fnUntraced(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { jpeg, png } = yield* Samples;
        const [heic, plain] = [yield* inNewFolder("photo.jpg"), yield* copyOf(jpeg, "photo.heic")];

        yield* made(() => heif(png, `${heic}.heic`));
        yield* fs.rename(`${heic}.heic`, heic);

        for (const path of [heic, plain]) {
          const { preview } = yield* photoOf(path);

          expect(yield* made(() => shown(preview))).toMatchObject({ corners: UPRIGHT_CORNERS });
        }
      }),
      TIMEOUT,
    );

    it.effect(
      "answers for each file of a batch in order, failing only those it cannot read",
      Effect.fnUntraced(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { jpeg, png } = yield* Samples;
        const { read } = yield* PhotoFiles.Service;
        const folder = yield* inNewFolder("batch");

        const [playlist, empty, gone] = [
          `${folder}/playlist.jpg`,
          `${folder}/empty.jpg`,
          `${folder}/gone.jpg`,
        ];

        yield* fs.makeDirectory(folder);
        yield* fs.writeFileString(playlist, "#EXTM3U\n#EXTINF:1,\n/etc/passwd\n");
        yield* fs.writeFileString(empty, "");

        const answers = yield* read(
          [playlist, jpeg, empty, gone, folder, png].map((path) => ({
            path,
            modifiedAt: MODIFIED,
          })),
        );

        expect(
          answers.map((answer) =>
            Result.match(answer, {
              onSuccess: ({ path }) => path,
              onFailure: ({ path, problem }) => ({ path, problem }),
            }),
          ),
        ).toEqual([
          { path: playlist, problem: "unsupported" },
          jpeg,
          { path: empty, problem: "unsupported" },
          { path: gone, problem: "missing" },
          { path: folder, problem: "damaged" },
          png,
        ]);
      }),
      TIMEOUT,
    );

    // What the comment inflates to is more than exiftool may allocate, and it ends without a word
    // of any file.
    it.effect(
      "reads the rest of a batch when one file runs exiftool out of memory",
      Effect.fnUntraced(function* () {
        const { jpeg, png } = yield* Samples;
        const { read } = yield* PhotoFiles.Service;
        const bomb = yield* inNewFolder("bomb.png");

        yield* made(() => pngWithBomb(png, bomb, 1536));

        const answers = yield* read(
          [jpeg, bomb, png].map((path) => ({ path, modifiedAt: MODIFIED })),
        );

        expect(answers.map(Result.isSuccess)).toEqual([true, false, true]);
        expect(answers[1]).toMatchObject({ failure: { path: bomb, problem: "damaged" } });
      }),
      TIMEOUT,
    );

    it.effect(
      "loses a tag longer than exiftool may print, and not the photo",
      Effect.fnUntraced(function* () {
        const path = yield* inNewFolder("flood.tif");

        yield* made(() => tiffWithMake(path, "A".repeat(5 * 1024 * 1024)));
        expect(yield* metadataOf(path)).toMatchObject({ camera: null });
      }),
      TIMEOUT,
    );

    it.effect(
      "draws what it can of a video whose decoder gives up at its first fault",
      Effect.fnUntraced(function* () {
        const path = yield* inNewFolder("video.3gp");

        yield* made(() => h263WithBrokenHeader(path));
        const photo = yield* photoOf(path);

        expect(photo).toMatchObject({ kind: "video", partial: true, height: 288 });
        expect(yield* made(() => shown(photo.preview))).toMatchObject({ corners: UPRIGHT_CORNERS });
      }),
      TIMEOUT,
    );

    it.effect.each(["jpg", "gif"])(
      "draws a %s that was cut off as far as it goes, and says so",
      Effect.fnUntraced(function* (extension) {
        const path = yield* inNewFolder(`photo.${extension}`);

        yield* made(() => cornerPicture(`${path}.${extension}`, 1600, 1200));
        yield* made(() => cutOff(`${path}.${extension}`, path, 0.6));
        const photo = yield* photoOf(path);
        const { corners } = yield* made(() => shown(photo.preview));

        expect(photo).toMatchObject({ partial: true, width: 1600, height: 1200 });
        expect(corners.slice(0, 2)).toEqual(["red", "lime"]);
        expect(corners[3]).not.toBe("yellow");
      }),
      TIMEOUT,
    );

    // ffmpeg draws nothing of a PNG or WebP without its end, and a JPEG without its start.
    it.effect.each([
      ["jpg", 0.02],
      ["png", 0.99],
      ["webp", 0.99],
    ] as const)(
      "says a %s cut off at %d of it is damaged, and leaves the previews that were there",
      Effect.fnUntraced(function* ([extension, share]) {
        const fs = yield* FileSystem.FileSystem;
        const { jpeg, png } = yield* Samples;
        const source = extension === "jpg" ? jpeg : `${png}.${extension}`;

        if (extension !== "jpg") yield* made(() => cornerPicture(source, 1600, 1200));
        const path = yield* copyOf(source, `photo.${extension}`);
        const { preview, thumb } = yield* photoOf(path);
        const drawn = yield* fs.readFile(preview);

        yield* made(() => cutOff(source, path, share));
        expect(yield* problemOf(path)).toMatchObject({
          _tag: "PhotoUnreadable",
          path,
          problem: "damaged",
        });
        expect(yield* fs.readFile(preview)).toEqual(drawn);
        expect(yield* fs.exists(thumb)).toBe(true);
        expect(yield* fs.readDirectory(`${path}.derived`)).toHaveLength(2);
      }),
      TIMEOUT,
    );

    it.effect(
      "takes a JPEG for whole whatever else is in its file",
      Effect.fnUntraced(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { jpeg } = yield* Samples;
        const [motion, broken] = [yield* copyOf(jpeg, "a.jpg"), yield* inNewFolder("b.jpg")];

        // Android writes a motion photo as a JPEG with a video after it.
        yield* made(() => cornerVideo(`${motion}.mp4`));
        yield* fs.writeFile(motion, yield* fs.readFile(`${motion}.mp4`), { flag: "a" });
        yield* made(() => jpegWithBrokenExif(jpeg, broken));

        for (const path of [motion, broken]) {
          const photo = yield* photoOf(path);

          expect(photo.partial).toBe(false);
          expect(yield* made(() => shown(photo.preview))).toMatchObject({
            corners: UPRIGHT_CORNERS,
          });
        }
      }),
      TIMEOUT,
    );

    it.effect.each(
      Object.entries(TILE_FAULTS).flatMap(([fault, broken]) =>
        ["heic", "avif"].map((extension) => ({ fault, extension, broken })),
      ),
    )(
      "draws the rest of a $extension with a tile $fault, and says so",
      Effect.fnUntraced(function* ({ extension, broken }) {
        const fs = yield* FileSystem.FileSystem;
        const { png } = yield* Samples;
        const path = yield* inNewFolder(`photo.${extension}`);

        // Tiles of which the last holds the corner.
        yield* made(() => heif(png, path, ["--cut-tiles", "448"]));
        yield* fs.writeFile(path, broken(Buffer.from(yield* fs.readFile(path))));
        const photo = yield* photoOf(path);
        const { corners } = yield* made(() => shown(photo.preview));

        expect(photo).toMatchObject({ partial: true, width: 1600, height: 1200 });
        expect(corners.slice(0, 2)).toEqual(["red", "lime"]);
        expect(corners[3]).not.toBe("yellow");
      }),
      TIMEOUT,
    );

    it.effect(
      "says a truncated HEIC of one piece is damaged",
      Effect.fnUntraced(function* () {
        const { png } = yield* Samples;
        const path = yield* inNewFolder("photo.heic");

        yield* made(() => heif(png, `${path}.heic`));
        yield* made(() => cutOff(`${path}.heic`, path, 0.9));
        expect(yield* problemOf(path)).toMatchObject({ path, problem: "damaged" });
      }),
      TIMEOUT,
    );

    it.effect(
      "tells a TIFF with a broken strip from a whole one",
      Effect.fnUntraced(function* () {
        const fs = yield* FileSystem.FileSystem;
        const [whole, broken] = [yield* inNewFolder("a.tif"), yield* inNewFolder("b.tif")];

        yield* made(() => cornerPicture(whole, 1600, 1200));
        const bytes = yield* fs.readFile(whole);
        const middle = Math.floor(bytes.length / 2);

        yield* fs.writeFile(broken, bytes.fill(0xff, middle, middle + 400));
        expect(yield* photoOf(whole)).toMatchObject({ partial: false });
        expect(yield* photoOf(broken)).toMatchObject({ partial: true, width: 1600, height: 1200 });
      }),
      TIMEOUT,
    );

    // heif-dec warns of this too, though the picture is whole.
    it.effect.each(["heic", "avif"])(
      "takes a %s whose colours are described twice, and differently, for whole",
      Effect.fnUntraced(function* (extension) {
        const { png } = yield* Samples;
        const path = yield* inNewFolder(`photo.${extension}`);

        yield* made(() => heif(png, path));
        yield* made(() => heifSaysPrimaries(path, 5));
        expect(yield* photoOf(path)).toMatchObject({ partial: false });
      }),
      TIMEOUT,
    );

    // The others have few enough pixels, but not enough memory for them with their transparency.
    it.effect.each([
      [20_000, 14_000, "grey"],
      [14_000, 14_000, "transparent"],
      [16_100, 16_100, "transparent"],
    ] as const)(
      "refuses a picture of %i by %i %s pixels",
      Effect.fnUntraced(function* ([width, height, colour]) {
        const path = yield* inNewFolder("huge.png");

        yield* made(() => hugePicture(path, width, height, colour));
        expect(yield* problemOf(path)).toMatchObject({ path, problem: "too-large" });
      }),
      TIMEOUT,
    );
  });

  // An ffmpeg whose first pass is stopped, as the folder it draws into is named, and no other.
  layer(
    Layer.unwrap(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stopped = `${yield* fs.makeTempDirectoryScoped({ prefix: "media-photos-" })}/ffmpeg`;

        yield* fs.writeFileString(
          stopped,
          [
            "#!/bin/sh",
            'case "$*" in',
            "  *-xerror*/killed/*) kill -KILL $$ ;;",
            "  *-xerror*/no-memory/*) exit 244 ;;",
            "  *-xerror*/no-thread/*) exit 245 ;;",
            "esac",
            `exec "${process.env["FFMPEG_PATH"] ?? "ffmpeg"}" "$@"`,
          ].join("\n"),
        );
        yield* fs.chmod(stopped, 0o755);

        return photosLayer({ FFMPEG_PATH: stopped });
      }),
    ).pipe(Layer.merge(samplesLayer), Layer.provideMerge(NodeServices.layer)),
    { excludeTestServices: true, timeout: TIMEOUT },
  )((it) => {
    it.effect.each([
      ["killed", "damaged"],
      ["no-memory", "too-large"],
      ["no-thread", "damaged"],
    ] as const)(
      "does not call a whole photo partial when its first pass was stopped: %s",
      Effect.fnUntraced(function* ([ending, problem]) {
        const { jpeg } = yield* Samples;
        const folder = yield* inNewFolder(ending);

        expect(yield* photoOf(jpeg, folder).pipe(Effect.flip)).toMatchObject({ problem });
      }),
      TIMEOUT,
    );
  });

  // An ffmpeg that never ends, as one stuck on a crafted file.
  layer(
    Layer.unwrap(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const slow = `${yield* fs.makeTempDirectoryScoped({ prefix: "media-photos-" })}/ffmpeg`;

        yield* fs.writeFileString(slow, "#!/bin/sh\nexec sleep 60\n");
        yield* fs.chmod(slow, 0o755);

        return photosLayer({ FFMPEG_PATH: slow, PROBE_TIMEOUT_SECONDS: "2" });
      }),
    ).pipe(Layer.merge(samplesLayer), Layer.provideMerge(NodeServices.layer)),
    { excludeTestServices: true, timeout: TIMEOUT },
  )((it) => {
    it.effect(
      "gives up on a file after the time limit, leaving nothing behind",
      Effect.fnUntraced(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { jpeg } = yield* Samples;
        const path = yield* copyOf(jpeg, "photo.jpg");

        expect(yield* problemOf(path)).toMatchObject({ path, problem: "timed-out" });
        expect(yield* fs.readDirectory(`${path}.derived`)).toEqual([]);
      }),
      TIMEOUT,
    );
  });

  layer(
    photosLayer({ FFMPEG_PATH: "/nonexistent/ffmpeg" }).pipe(
      Layer.merge(samplesLayer),
      Layer.provideMerge(NodeServices.layer),
    ),
    { excludeTestServices: true, timeout: TIMEOUT },
  )((it) => {
    it.effect(
      "blames the server, not the photo, when a tool is not installed",
      Effect.fnUntraced(function* () {
        const { jpeg } = yield* Samples;

        expect(yield* problemOf(yield* copyOf(jpeg, "photo.jpg"))).toBeInstanceOf(
          PhotoFiles.PhotoWorkFailed,
        );
      }),
      TIMEOUT,
    );
  });
});

// By itself, as it changes the folder the server runs in.
describe.skipIf(!available)("the folder the server runs in", () => {
  layer(testLayer, { excludeTestServices: true, timeout: TIMEOUT })((it) => {
    it.effect(
      "runs no exiftool configuration there, which is a program",
      Effect.fnUntraced(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { jpeg } = yield* Samples;
        const ran = yield* inNewFolder("ran");
        const folder = yield* inNewFolder("server");
        const before = process.cwd();

        yield* fs.makeDirectory(folder);
        yield* fs.writeFileString(
          `${folder}/.ExifTool_config`,
          `open(my $file, '>', '${ran}'); close($file); 1;\n`,
        );
        yield* Effect.acquireUseRelease(
          Effect.sync(() => {
            process.chdir(folder);
          }),
          () => photoOf(jpeg, `${folder}/derived`),
          () =>
            Effect.sync(() => {
              process.chdir(before);
            }),
        );
        expect(yield* fs.exists(ran)).toBe(false);

        // The same file does run in an exiftool that is let.
        yield* made(() => exiftoolIn(folder));
        expect(yield* fs.exists(ran)).toBe(true);
      }),
      TIMEOUT,
    );
  });
});

/** The photo service when each tool may allocate less than it is to be limited to. */
const limitedLayer = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const folder = yield* fs.makeTempDirectoryScoped({ prefix: "media-photos-" });
    const before = process.env["PATH"] ?? "";

    yield* fs.writeFileString(
      `${folder}/setpriv`,
      `#!/bin/sh\nPATH='${before}' exec prlimit --data=500000000 setpriv "$@"\n`,
    );
    yield* fs.chmod(`${folder}/setpriv`, 0o755);
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        process.env["PATH"] = `${folder}:${before}`;
      }),
      () =>
        Effect.sync(() => {
          process.env["PATH"] = before;
        }),
    );

    return photosLayer();
  }),
).pipe(Layer.merge(samplesLayer), Layer.provideMerge(NodeServices.layer));

// By itself, as it changes where the server finds its tools.
describe.skipIf(!available)("a server that cannot set a limit", () => {
  layer(limitedLayer, { excludeTestServices: true, timeout: TIMEOUT })((it) => {
    it.effect(
      "is blamed, not the photo",
      Effect.fnUntraced(function* () {
        const { jpeg } = yield* Samples;

        expect(yield* problemOf(jpeg)).toBeInstanceOf(PhotoFiles.PhotoWorkFailed);
      }),
      TIMEOUT,
    );
  });
});
