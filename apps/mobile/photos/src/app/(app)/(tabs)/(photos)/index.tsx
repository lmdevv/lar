import type { Tile, Want } from "@lar-media/photos-core/tile";
import { useCallback } from "react";

import { usePhotoList } from "@/library/lists";
import { FailedPhotos, GridTrouble, NoPhotos, WaitingPhotos } from "@/timeline/states";
import { Timeline } from "@/timeline/timeline";
import { useOpenPhoto, useTopTaps } from "@/viewer/open-photo";
import type { PhotoGrid } from "@/viewer/open-photo";

export default function Photos() {
  const { list, shown } = usePhotoList("timeline");
  const { months, tiles, failure } = shown;
  const open = useOpenPhoto();
  const scrollsToTop = useTopTaps();

  const want = useCallback((wants: ReadonlyArray<Want>) => list.want("grid", wants), [list]);

  const openFrom = useCallback(
    (tile: Tile, grid: PhotoGrid) => open({ view: "timeline", tile, grid }),
    [open],
  );

  if (months === null)
    return failure === null ? <WaitingPhotos /> : <FailedPhotos failure={failure} />;

  if (months.length === 0) return <NoPhotos />;

  return (
    <>
      <Timeline
        months={months}
        tiles={tiles}
        scrollsToTop={scrollsToTop}
        onWant={want}
        onOpen={openFrom}
      />
      <GridTrouble failure={failure} />
    </>
  );
}
