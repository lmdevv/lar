import { MediaLabels } from "@lar-media/sdk/effect";

import type { MediaVersion } from "@/lib/catalog";

const HDR_LABELS = {
  none: null,
  hdr10: "HDR10",
  hdr10plus: "HDR10+",
  hlg: "HLG",
  dolby_vision: "DV",
} as const;

const resolution = (height: number): string => {
  if (height >= 2000) return "2160p";

  if (height >= 1000) return "1080p";

  if (height >= 700) return "720p";

  return `${height}p`;
};

/** A version's picture as the admin screens print it, such as `2160p · HEVC HDR10`. */
export const qualityLabel = (version: MediaVersion): string => {
  if (version.height === null || version.videoCodec === null) return "No video";

  const codec = MediaLabels.codecLabel(version.videoCodec);
  const hdr = HDR_LABELS[version.hdr];

  return `${resolution(version.height)} · ${hdr === null ? codec : `${codec} ${hdr}`}`;
};

/** The last segment of a path, such as `Alien.1979.mkv`. */
export const fileName = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

/** A title with its year, such as `Alien (1979)`. */
export const titleWithYear = (title: {
  readonly name: string;
  readonly year: number | null;
}): string => (title.year === null ? title.name : `${title.name} (${title.year})`);
