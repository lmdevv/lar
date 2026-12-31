import { factsOf, isShared } from "@lar-media/photos-core/album";
import type { Album } from "@lar-media/photos-core/album";
import { UsersIcon } from "lucide-react";

/**
 * An album in one muted line, with a sign when anyone else sees it.
 *
 * @param shown - How many of its photos the person sees, once that is known.
 */
export function AlbumFacts({
  album,
  shown = null,
}: {
  readonly album: Album;
  readonly shown?: number | null;
}) {
  return (
    <span className="flex min-w-0 items-center gap-1.5 text-label/label text-text-muted">
      <span className="truncate">{factsOf(album, shown)}</span>
      {isShared(album) ? (
        <>
          <UsersIcon className="size-3.5 shrink-0" strokeWidth={1.75} aria-hidden />
          <span className="sr-only">Shared</span>
        </>
      ) : null}
    </span>
  );
}
