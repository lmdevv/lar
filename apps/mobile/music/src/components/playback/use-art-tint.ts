import { Image } from "expo-image";
import { useEffect, useState } from "react";

import { artKey, blurhashAverage, parseHex, playerTint } from "@/lib/art-tint";
import type { Rgb } from "@/lib/art-tint";
import { artSource } from "@lar-media/music-core/media-url";
import { useThemeColor } from "@/lib/theme-color";
import { useServer } from "@/session/connection";
import { coverUnread } from "@/session/media-requests";

const averages = new Map<string, Rgb>();

/**
 * The average sRGB color of the artwork at `artUrl`, sampled from its smallest copy and cached by
 * URL path. Returns null when `artUrl` is null, still loading, or unreadable.
 */
export const useArtAverage = (artUrl: string | null): Rgb | null => {
  const { mediaUrl } = useServer();
  const key = artUrl === null ? null : artKey(artUrl);
  const [read, setRead] = useState<{ readonly key: string; readonly average: Rgb } | null>(null);

  useEffect(() => {
    if (artUrl === null || key === null) return undefined;
    let current = true;

    const download = async () => {
      // The average of one pixel needs only the smallest copy, and this download skips the cache.
      const smallest = artSource(mediaUrl, artUrl, 1)?.uri ?? artUrl;
      const hash = await Image.generateBlurhashAsync(smallest, [1, 1]).catch(coverUnread(smallest));

      return hash === null ? null : blurhashAverage(hash);
    };

    const sample = async () => {
      const average = averages.get(key) ?? (await download());

      if (average === null) return;
      averages.set(key, average);

      if (current) setRead({ key, average });
    };

    void sample();

    return () => {
      current = false;
    };
  }, [artUrl, key, mediaUrl]);

  if (key === null) return null;

  // The compiler caches the `averages` answer by `key`, even an empty one, so the effect always puts
  // the color in state, and state wins.
  return read?.key === key ? read.average : (averages.get(key) ?? null);
};

/**
 * The player background for the cover at `artUrl`, or null to use `--color-player` (no cover, or
 * its color is still being read).
 */
export const useArtTint = (artUrl: string | null): string | null => {
  const base = parseHex(useThemeColor("--color-player"));
  const average = useArtAverage(artUrl);

  return average === null || base === null ? null : playerTint(average, base);
};
