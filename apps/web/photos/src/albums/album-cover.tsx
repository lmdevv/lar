import type { Album } from "@lar-media/photos-core/album";
import { tileOf } from "@lar-media/photos-core/row";
import { cn } from "@lar-media/ui/lib/utils";
import { ImagesIcon } from "lucide-react";

import { TilePicture } from "@/timeline/photo-tile";

/** An album's newest photo as a square, or a sign that it shows none. */
export function AlbumCover({
  album,
  className,
}: {
  readonly album: Pick<Album, "id" | "cover">;
  readonly className?: string;
}) {
  return (
    <span
      aria-hidden
      className={cn("block aspect-square overflow-hidden rounded-control bg-surface", className)}
    >
      {album.cover === null ? (
        <span className="flex size-full items-center justify-center text-text-muted">
          <ImagesIcon className="size-1/3 max-w-12" strokeWidth={1.25} />
        </span>
      ) : (
        <TilePicture tile={tileOf(album.cover, album.id)} />
      )}
    </span>
  );
}
