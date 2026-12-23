import { Cache, Effect, Exit, FileSystem, Option, Schema, Semaphore, Stream } from "effect";

import * as MediaTools from "../../media/media-tools.ts";
import { streamPiped } from "../music-tools.ts";
import { readBounded } from "../radio/playlists.ts";
import * as RadioSource from "../radio/source.ts";

const MAX_INPUT = 2 * 1024 * 1024;

const MAX_HTML = 64 * 1024;

const MAX_DATA_URL = 256 * 1024;

const MAX_EDGE = 512;

const MIN_CRISP_EDGE = 128;

const MAX_OG_ASPECT = 1.5;

const MAX_HOMEPAGE_CANDIDATES = 4;

const PNG_PREFIX = "data:image/png;base64,";

const JPEG_PREFIX = "data:image/jpeg;base64,";

const MAX_PNG = Math.floor((MAX_DATA_URL - PNG_PREFIX.length) / 4) * 3;

const MAX_JPEG = Math.floor((MAX_DATA_URL - JPEG_PREFIX.length) / 4) * 3;

const DECODER_GUARDS = [
  "-max_alloc",
  "67108864",
  "-max_pixels",
  "16777216",
  "-max_streams",
  "32",
  "-protocol_whitelist",
  "file",
  "-format_whitelist",
  "png_pipe,jpeg_pipe,webp_pipe,ico,gif",
  "-codec_whitelist",
  "png,mjpeg,webp,bmp,gif",
] as const;

const ALPHA_PIX_FMT = /(?:rgba|bgra|argb|abgr|yuva|ya8|ya16|gbrap|pal8)/iu;

const ProbeStream = Schema.Struct({
  index: Schema.Int,
  codec_type: Schema.optionalKey(Schema.String),
  width: Schema.optionalKey(Schema.Int),
  height: Schema.optionalKey(Schema.Int),
  pix_fmt: Schema.optionalKey(Schema.String),
});

const ProbeOutput = Schema.Struct({
  streams: Schema.Array(ProbeStream),
});

const decodeProbe = Schema.decodeUnknownOption(Schema.fromJsonString(ProbeOutput));

/** The station URLs used to locate a broadcaster logo. */
export interface ArtworkLookup {
  readonly faviconUrl: string | null;
  readonly homepageUrl: string | null;
}

/** A candidate icon URL extracted from a station's homepage HTML. */
export interface IconCandidate {
  readonly url: string;
  readonly kind: "touch" | "icon" | "og";
  readonly declaredSize: number;
}

interface ProbedImage {
  readonly file: string;
  readonly streamIndex: number;
  readonly width: number;
  readonly height: number;
  readonly hasAlpha: boolean;
}

const EMPTY_CANDIDATES: ReadonlyArray<IconCandidate> = [];

const attribute = (tag: string, name: string): string | null => {
  const match = new RegExp(
    `(?:^|[\\s/])${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\`]+))`,
    "iu",
  ).exec(tag);

  return match?.[1] ?? match?.[2] ?? match?.[3] ?? null;
};

const largestDeclaredSize = (sizes: string | null): number => {
  if (sizes === null) return 0;
  let best = 0;

  for (const match of sizes.matchAll(/(\d+)\s*x\s*(\d+)/giu)) {
    const width = Number(match[1]);
    const height = Number(match[2]);
    const edge = Math.max(width, height);

    if (Number.isFinite(edge) && edge > best) best = edge;
  }

  return best;
};

const httpUrl = (raw: string | null, base: string): string | null => {
  if (raw === null) return null;
  const trimmed = raw.trim();

  if (trimmed === "") return null;
  const parsed = URL.parse(trimmed, base);

  if (
    parsed === null ||
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username !== "" ||
    parsed.password !== ""
  )
    return null;

  return parsed.href;
};

/**
 * Extracts icon and square social-image candidates from a station's homepage head, ordered by
 * likelihood of being a crisp square station mark.
 */
export const discoverHomepageIcons = (
  html: string,
  baseUrl: string,
): ReadonlyArray<IconCandidate> => {
  const touch: Array<IconCandidate> = [];
  const icons: Array<IconCandidate> = [];
  const og: Array<IconCandidate> = [];

  for (const [tag] of html.matchAll(/<link\b[^>]*>/giu)) {
    const rel = attribute(tag, "rel")?.toLowerCase() ?? "";
    const url = httpUrl(attribute(tag, "href"), baseUrl);

    if (url === null) continue;
    const declaredSize = largestDeclaredSize(attribute(tag, "sizes"));

    if (rel.includes("apple-touch-icon")) {
      touch.push({ url, kind: "touch", declaredSize });
    } else if (/\bicon\b/u.test(rel)) {
      if (declaredSize > 0 && declaredSize < 64) continue;
      icons.push({ url, kind: "icon", declaredSize });
    }
  }

  const originTouch = httpUrl("/apple-touch-icon.png", baseUrl);

  for (const [tag] of html.matchAll(/<meta\b[^>]*>/giu)) {
    const key = (attribute(tag, "property") ?? attribute(tag, "name"))?.toLowerCase() ?? "";

    if (key !== "og:image" && key !== "og:image:url" && key !== "twitter:image") continue;
    const url = httpUrl(attribute(tag, "content"), baseUrl);

    if (url !== null) og.push({ url, kind: "og", declaredSize: 0 });
  }

  touch.sort((left, right) => right.declaredSize - left.declaredSize);
  icons.sort((left, right) => right.declaredSize - left.declaredSize);

  const ordered: Array<IconCandidate> = [
    ...touch,
    ...icons,
    ...(originTouch === null
      ? []
      : [{ url: originTouch, kind: "touch" as const, declaredSize: 0 }]),
    ...og,
  ];

  const seen = new Set<string>();
  const unique: Array<IconCandidate> = [];

  for (const candidate of ordered) {
    if (seen.has(candidate.url)) continue;
    seen.add(candidate.url);
    unique.push(candidate);
  }

  return unique;
};

const largestEdge = (image: Pick<ProbedImage, "width" | "height">): number =>
  Math.max(image.width, image.height);

const aspectRatio = (image: Pick<ProbedImage, "width" | "height">): number =>
  Math.max(image.width, image.height) / Math.max(1, Math.min(image.width, image.height));

const scaleExpr = (edge: number) =>
  `scale='min(${String(edge)},iw)':'min(${String(edge)},ih)':force_original_aspect_ratio=decrease:flags=lanczos`;

const pngArgs = (image: ProbedImage, edge: number) => [
  "-nostdin",
  "-v",
  "error",
  "-xerror",
  "-threads",
  "1",
  ...DECODER_GUARDS,
  "-i",
  image.file,
  "-map",
  `0:${String(image.streamIndex)}`,
  "-filter_threads",
  "1",
  "-vf",
  `format=rgba,premultiply=inplace=1,${scaleExpr(edge)},unpremultiply=inplace=1,setsar=1,sidedata=mode=delete`,
  "-map_metadata",
  "-1",
  "-frames:v",
  "1",
  "-c:v",
  "png",
  "-threads",
  "1",
  "-f",
  "image2pipe",
  "pipe:3",
];

const jpegArgs = (image: ProbedImage, edge: number, quality: number) => [
  "-nostdin",
  "-v",
  "error",
  "-xerror",
  "-threads",
  "1",
  ...DECODER_GUARDS,
  "-i",
  image.file,
  ...(image.hasAlpha
    ? [
        "-filter_complex_threads",
        "1",
        "-filter_complex",
        [
          `[0:${String(image.streamIndex)}]format=rgba,premultiply=inplace=1,${scaleExpr(edge)},unpremultiply=inplace=1,setsar=1[fg]`,
          `[fg]split[ref][top]`,
          `[ref]drawbox=x=0:y=0:w=iw:h=ih:color=0x767676:t=fill[bg]`,
          `[bg][top]overlay=0:0:shortest=1,sidedata=mode=delete`,
        ].join(";"),
      ]
    : [
        "-map",
        `0:${String(image.streamIndex)}`,
        "-filter_threads",
        "1",
        "-vf",
        `${scaleExpr(edge)},setsar=1,sidedata=mode=delete`,
      ]),
  "-map_metadata",
  "-1",
  "-frames:v",
  "1",
  "-c:v",
  "mjpeg",
  "-pix_fmt",
  "yuvj444p",
  "-threads",
  "1",
  "-q:v",
  String(quality),
  "-f",
  "image2pipe",
  "pipe:3",
];

const readHtmlHead = <E>(body: Stream.Stream<Uint8Array, E>, limit: number) =>
  Effect.gen(function* () {
    const chunks: Array<Uint8Array> = [];
    let read = 0;

    yield* body.pipe(
      Stream.takeWhile(() => read < limit),
      Stream.runForEach((chunk) =>
        Effect.sync(() => {
          const remaining = limit - read;

          if (remaining <= 0) return;
          const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
          chunks.push(slice);
          read += slice.length;
        }),
      ),
    );

    return new TextDecoder().decode(Buffer.concat(chunks));
  });

const isHtml = (contentType: string): boolean =>
  contentType === "text/html" || contentType === "application/xhtml+xml";

/** Shares each broadcaster's logo across listeners. Returns null when the logo is unavailable. */
export const make = Effect.gen(function* () {
  const upstream = yield* RadioSource.Service;
  const fs = yield* FileSystem.FileSystem;
  const tools = yield* MediaTools.Service;
  const slots = yield* Semaphore.make(4);

  const probe = Effect.fnUntraced(function* (file: string) {
    const raw = yield* tools.ffprobe([
      "-v",
      "error",
      ...DECODER_GUARDS,
      "-show_entries",
      "stream=index,codec_type,width,height,pix_fmt",
      "-of",
      "json",
      file,
    ]);

    const parsed = decodeProbe(raw);

    if (Option.isNone(parsed)) return null;

    let best: ProbedImage | null = null;

    for (const stream of parsed.value.streams) {
      if (stream.codec_type !== "video") continue;
      const { width, height } = stream;

      if (width === undefined || height === undefined || width <= 0 || height <= 0) continue;

      if (best === null || width * height > best.width * best.height) {
        best = {
          file,
          streamIndex: stream.index,
          width,
          height,
          hasAlpha: stream.pix_fmt !== undefined && ALPHA_PIX_FMT.test(stream.pix_fmt),
        };
      }
    }

    return best;
  });

  const downloadImage = Effect.fnUntraced(
    function* (url: string) {
      const bytes = yield* Effect.scoped(
        Effect.gen(function* () {
          const source = yield* upstream.open(url, "artwork");

          return yield* readBounded(source.body, MAX_INPUT);
        }),
      );

      if (bytes.length === 0) return null;
      const file = yield* fs.makeTempFileScoped();
      yield* fs.writeFile(file, bytes);

      return yield* probe(file);
    },
    Effect.timeout("5 seconds"),
    Effect.orElseSucceed(() => null),
  );

  const readHomepageCandidates = Effect.fnUntraced(
    function* (homepageUrl: string) {
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const source = yield* upstream.open(homepageUrl, "artwork");

          if (!isHtml(source.contentType)) return EMPTY_CANDIDATES;
          const html = yield* readHtmlHead(source.body, MAX_HTML);

          return discoverHomepageIcons(html, source.url);
        }),
      );
    },
    Effect.timeout("3 seconds"),
    Effect.orElseSucceed(() => EMPTY_CANDIDATES),
  );

  const encode = Effect.fnUntraced(function* (image: ProbedImage) {
    if (image.hasAlpha) {
      for (const edge of [MAX_EDGE, 384]) {
        const png = yield* readBounded(streamPiped(tools, pngArgs(image, edge)), MAX_PNG).pipe(
          Effect.orElseSucceed(() => null),
        );

        if (png !== null && png.length > 0) {
          return PNG_PREFIX + Buffer.from(png).toString("base64");
        }
      }
    }

    for (const [edge, quality] of [
      [MAX_EDGE, 3],
      [MAX_EDGE, 5],
      [384, 5],
      [256, 6],
    ] as const) {
      const jpeg = yield* readBounded(
        streamPiped(tools, jpegArgs(image, edge, quality)),
        MAX_JPEG,
      ).pipe(Effect.orElseSucceed(() => null));

      if (jpeg !== null && jpeg.length > 0) {
        return JPEG_PREFIX + Buffer.from(jpeg).toString("base64");
      }
    }

    return null;
  });

  const load = Effect.fnUntraced(
    function* (key: string) {
      const separator = key.indexOf("\u0000");
      const rawFavicon = separator === -1 ? key : key.slice(0, separator);
      const rawHomepage = separator === -1 ? "" : key.slice(separator + 1);
      const faviconUrl = rawFavicon === "" ? null : rawFavicon;
      const homepageUrl = rawHomepage === "" ? null : rawHomepage;

      let best = faviconUrl === null ? null : yield* downloadImage(faviconUrl);

      if ((best === null || largestEdge(best) < MIN_CRISP_EDGE) && homepageUrl !== null) {
        let upgraded = best;

        yield* Effect.gen(function* () {
          const candidates = (yield* readHomepageCandidates(homepageUrl))
            .filter((candidate) => candidate.url !== faviconUrl)
            .slice(0, MAX_HOMEPAGE_CANDIDATES);

          for (const candidate of candidates) {
            const probed = yield* downloadImage(candidate.url);

            if (probed === null) continue;

            if (candidate.kind === "og" && aspectRatio(probed) > MAX_OG_ASPECT) continue;

            if (upgraded === null || largestEdge(probed) > largestEdge(upgraded)) {
              upgraded = probed;
            }

            if (largestEdge(upgraded) >= MIN_CRISP_EDGE) break;
          }
        }).pipe(
          Effect.timeout("5 seconds"),
          Effect.orElseSucceed(() => undefined),
        );

        best = upgraded;
      }

      if (best === null) return null;

      return yield* encode(best);
    },
    Effect.scoped,
    Effect.timeout("12 seconds"),
    slots.withPermits(1),
    Effect.orElseSucceed(() => null),
  );

  const images = yield* Cache.makeWith(load, {
    capacity: 512,
    timeToLive: (exit) => (Exit.isFailure(exit) ? 0 : exit.value === null ? "5 minutes" : "1 day"),
  });

  return ({ faviconUrl, homepageUrl }: ArtworkLookup) =>
    faviconUrl === null && homepageUrl === null
      ? Effect.succeed(null)
      : Cache.get(images, `${faviconUrl ?? ""}\u0000${homepageUrl ?? ""}`);
});
