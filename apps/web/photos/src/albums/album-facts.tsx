import { UsersIcon } from "lucide-react";

import { isShared } from "@/library/album";
import type { Album } from "@/library/album";
import { countText } from "@/library/count-text";

/**
 * An album in one muted line: how many photos it holds, whose it is when it is someone else's, and
 * who else sees it.
 *
 * @param shown - How many of its photos the person sees, once that is known. Until then it is what
 *   the album holds, which a person who may only look is not told, since they may not see them all.
 */
export function AlbumFacts({
  album,
  shown = null,
}: {
  readonly album: Album;
  readonly shown?: number | null;
}) {
  const { access, owner, visibility } = album;
  const count = shown ?? album.count;

  const words = [
    count === null ? null : countText(count),
    access === "owner" ? null : (owner?.name ?? null),
    visibility === "shared" ? "Everyone" : null,
  ].filter((part) => part !== null);

  return (
    <span className="flex min-w-0 items-center gap-1.5 text-label/label text-text-muted">
      <span className="truncate">{words.join(" · ")}</span>
      {isShared(album) ? (
        <>
          <UsersIcon className="size-3.5 shrink-0" strokeWidth={1.75} aria-hidden />
          <span className="sr-only">Shared</span>
        </>
      ) : null}
    </span>
  );
}
