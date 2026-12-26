import { resolveArtistAvatar } from "@lar-media/contracts/artist-artwork";
import type { ArtistAvatarInput } from "@lar-media/contracts/artist-artwork";
import { useLoadableArtist } from "@lar-media/sdk/react";

import { placeholderGradient } from "@/lib/art";
import { coverSrc } from "@/lib/art-src";
import { useDrawnPixels } from "@/lib/use-drawn-pixels";
import { cn } from "@/lib/utils";

/** Visual size scale for {@link ArtistAvatar} monogram typography and static-render fallback sizing. */
type ArtistAvatarSize = "xs" | "sm" | "md" | "lg" | "xl";

const MONOGRAM_TEXT: Readonly<Record<ArtistAvatarSize, string>> = {
  xs: "text-xs/xs",
  sm: "text-md/md",
  md: "text-xl/xl",
  lg: "text-2xl/2xl",
  xl: "text-2xl/2xl md:text-display/display",
};

/** Fallback device pixels used when rendering without `ResizeObserver`, such as static markup. */
const FALLBACK_PIXELS: Readonly<Record<ArtistAvatarSize, number>> = {
  xs: 96,
  sm: 144,
  md: 336,
  lg: 384,
  xl: 480,
};

/**
 * Circular artist avatar backed by a deterministic gradient: prefers a dedicated portrait with
 * upper-center face-safe framing, falls back to centered album artwork, and finally renders
 * uppercase monogram initials if no artwork is available or if image loads fail.
 */
export function ArtistAvatar({
  artist,
  size = "md",
  className,
}: {
  readonly artist: ArtistAvatarInput;
  readonly size?: ArtistAvatarSize;
  readonly className?: string;
}) {
  const [loadable, markFailed] = useLoadableArtist(artist);
  const [frame, pixels] = useDrawnPixels();
  const resolved = resolveArtistAvatar(loadable);

  const effectivePixels =
    pixels ?? (typeof ResizeObserver === "undefined" ? FALLBACK_PIXELS[size] : null);

  return (
    <div
      ref={frame}
      data-artist-avatar-kind={resolved.kind}
      className={cn(
        "relative flex shrink-0 items-center justify-center overflow-hidden rounded-full",
        className,
      )}
      style={{ backgroundImage: placeholderGradient(artist.id, 160) }}
    >
      {resolved.kind === "monogram" ? (
        <span
          aria-hidden
          className={cn(
            "absolute inset-0 flex items-center justify-center bg-dark-canvas/40 font-sans font-bold tracking-tight text-dark-text select-none",
            MONOGRAM_TEXT[size],
          )}
        >
          {resolved.initials}
        </span>
      ) : effectivePixels !== null ? (
        <img
          src={coverSrc(resolved.url, effectivePixels)}
          alt=""
          loading="lazy"
          decoding="async"
          className={cn(
            "absolute inset-0 size-full object-cover",
            resolved.kind === "portrait" ? "object-[50%_20%]" : "object-center",
          )}
          onError={() => markFailed(resolved.url)}
        />
      ) : null}
    </div>
  );
}
