import type { Want } from "@lar-media/photos-core/tile";
import { useCallback } from "react";

import { usePhotoList } from "@/library/lists";
import { FailedPhotos, GridTrouble, NoPhotos, WaitingPhotos } from "@/timeline/states";
import { Timeline } from "@/timeline/timeline";

export default function Photos() {
  const { list, shown } = usePhotoList("timeline");
  const { months, tiles, failure } = shown;

  const want = useCallback((wants: ReadonlyArray<Want>) => list.want("grid", wants), [list]);

  if (months === null)
    return failure === null ? <WaitingPhotos /> : <FailedPhotos failure={failure} />;

  if (months.length === 0) return <NoPhotos />;

  return (
    <>
      <Timeline months={months} tiles={tiles} onWant={want} />
      <GridTrouble failure={failure} />
    </>
  );
}
