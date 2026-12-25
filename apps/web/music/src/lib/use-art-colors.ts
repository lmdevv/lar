import { useEffect, useState } from "react";

import { placeholderColors } from "./art";

const SAMPLE = 8;

/**
 * Averages non-transparent pixels so station logos with transparent backgrounds tint the backdrop
 * with the artwork's real colors instead of darkening toward black.
 */
export const averageOpaqueColor = (pixels: Uint8ClampedArray): string | null => {
  let red = 0;
  let green = 0;
  let blue = 0;
  let weight = 0;

  for (let offset = 0; offset < pixels.length; offset += 4) {
    const alpha = pixels[offset + 3] ?? 0;

    if (alpha === 0) continue;

    red += (pixels[offset] ?? 0) * alpha;
    green += (pixels[offset + 1] ?? 0) * alpha;
    blue += (pixels[offset + 2] ?? 0) * alpha;
    weight += alpha;
  }

  if (weight === 0) return null;

  return `rgb(${Math.round(red / weight)} ${Math.round(green / weight)} ${Math.round(blue / weight)})`;
};

const sampleArt = (image: HTMLImageElement): string | null => {
  const canvas = document.createElement("canvas");
  canvas.width = SAMPLE;
  canvas.height = SAMPLE;

  const context = canvas.getContext("2d");

  if (context === null) return null;

  try {
    context.drawImage(image, 0, 0, SAMPLE, SAMPLE);
    const { data } = context.getImageData(0, 0, SAMPLE, SAMPLE);

    return averageOpaqueColor(data);
  } catch {
    return null;
  }
};

/**
 * Samples the average non-transparent sRGB color of the image at `url` when it loads with CORS, or
 * null while loading or when unreadable.
 */
export const useSampledColor = (url: string | null): string | null => {
  const [sampled, setSampled] = useState<{ readonly url: string; readonly color: string } | null>(
    null,
  );

  useEffect(() => {
    if (url === null) return undefined;

    const image = new Image();
    const loading = new AbortController();

    if (!url.startsWith("data:")) image.crossOrigin = "anonymous";
    image.decoding = "async";
    image.addEventListener(
      "load",
      () => {
        const color = sampleArt(image);

        if (color !== null) setSampled({ url, color });
      },
      { signal: loading.signal },
    );
    image.src = url;

    return () => loading.abort();
  }, [url]);

  return sampled !== null && sampled.url === url ? sampled.color : null;
};

/**
 * The colors that tint Now Playing (the runtime `--color-art`): sampled from the cover when it
 * loads with CORS, otherwise the cover's placeholder colors.
 */
export const useArtColors = (url: string | null, seed: string): readonly [string, string] => {
  const sampled = useSampledColor(url);

  return sampled === null ? placeholderColors(seed) : [sampled, sampled];
};
