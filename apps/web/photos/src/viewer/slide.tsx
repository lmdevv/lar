import { boxIn } from "@lar-media/photos-core/frame";
import type { Size } from "@lar-media/photos-core/frame";
import type { PictureFile, Tile } from "@lar-media/photos-core/tile";
import { ImageOffIcon, HourglassIcon } from "lucide-react";
import { useEffect, useEffectEvent, useMemo } from "react";

import { FileImage } from "@/library/file-image";
import { useFile } from "@/library/pictures";
import { blurImage } from "@/timeline/blur";

import type { Zoom } from "./zoom";

/** A photo's own file can be many times as large as the pictures made of it. */
const ORIGINAL_SLOW = 10;

/** One of a photo's files, drawn over the ones before it once it has loaded. */
function Layer({
  file,
  first,
  slow,
  onDrawn,
}: {
  readonly file: PictureFile | null;
  /** Whether its photo is the open one. */
  readonly first: boolean;
  readonly slow?: number | undefined;
  readonly onDrawn?: () => void;
}) {
  const loaded = useFile(file);
  const startOver = useEffectEvent(() => loaded.retry?.());

  // A person who opens a photo wants it now, whatever became of it at the side.
  useEffect(() => {
    if (first) startOver();
  }, [first]);

  return (
    <FileImage
      file={loaded}
      first={first}
      slow={slow}
      onDrawn={onDrawn}
      className="absolute inset-0 size-full select-none [-webkit-touch-callout:none]"
    />
  );
}

/**
 * A photo as large as the frame shows it whole: its blur, then the grid's picture, then the large
 * one, and past that its own file once a person zooms in.
 *
 * @param closeUp - The photo's own file, for the photo on the stage alone.
 * @param current - Whether it is the photo on the stage, whose pictures load before all others.
 * @param large - Whether it is its turn to load its large picture.
 * @param onDrawn - Hears the photo's id once its large picture is drawn.
 */
export function Slide({
  tile,
  frame,
  zoom,
  closeUp,
  current,
  large,
  onDrawn,
}: {
  readonly tile: Tile;
  readonly frame: Size;
  readonly zoom: Zoom;
  readonly closeUp: PictureFile | null;
  readonly current: boolean;
  readonly large: boolean;
  readonly onDrawn: (id: string) => void;
}) {
  const box = boxIn(frame, tile);
  const blur = useMemo(() => (tile.blur === null ? null : blurImage(tile.blur)), [tile.blur]);

  if (box.width === 0) {
    const Icon = tile.state === "failed" ? ImageOffIcon : HourglassIcon;

    return (
      <div className="flex flex-col items-center gap-4 text-text-muted">
        <Icon className="size-10" strokeWidth={1.25} aria-hidden />
        <p className="text-body/body">
          {tile.state === "failed" ? "This one can't be shown" : "Not ready yet"}
        </p>
      </div>
    );
  }

  return (
    <div
      data-slot="photo"
      className="relative shrink-0 bg-cover bg-center will-change-transform"
      style={{
        ...box,
        transform: `translate(${zoom.x}px, ${zoom.y}px) scale(${zoom.scale})`,
        backgroundImage: blur === null ? undefined : `url("${blur}")`,
      }}
    >
      <Layer file={tile.thumb} first={current} />
      {large ? (
        <Layer file={tile.preview} first={current} onDrawn={() => onDrawn(tile.id)} />
      ) : null}
      {zoom.scale > 1 ? <Layer file={closeUp} first={current} slow={ORIGINAL_SLOW} /> : null}
    </div>
  );
}
