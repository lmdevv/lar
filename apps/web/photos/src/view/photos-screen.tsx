import { useNavigate, useRouter } from "@tanstack/react-router";
import { useCallback, useMemo, useState } from "react";

import { usePhotoList } from "@/library/lists";
import type { ViewName } from "@/library/lists";
import type { ShownPhotos } from "@/library/photo-list";
import { AppShell, TOP_BAR_HEIGHT } from "@/shell/app-shell";
import { NOTHING, isPicking } from "@/timeline/selection";
import type { Selection } from "@/timeline/selection";
import { SelectionBar } from "@/timeline/selection-bar";
import type { Picked, Spot, Tile, Want } from "@/timeline/tile";
import { Timeline } from "@/timeline/timeline";
import { useViewer } from "@/viewer/use-viewer";

import { FailedPhotos, LoadTrouble, NoPhotos, TITLES, WaitingPhotos } from "./screen-states";
import { SelectionActions } from "./selection-actions";
import { useUndoKey } from "./toasts";

/** A photo among the loaded ones, and where it is. */
interface Found extends Spot {
  readonly tile: Tile;
}

const findPhoto = (tiles: ShownPhotos["tiles"], id: string | undefined): Found | null => {
  if (id === undefined) return null;

  for (const [month, { tiles: held }] of tiles) {
    const tile = held.find((each) => each.id === id);

    if (tile !== undefined) return { month, id, tile };
  }

  return null;
};

/** The selected photos as they are now, such as whether each is a favorite by now. */
const asTheyAre = (
  photos: ReadonlyMap<string, Picked>,
  tiles: ShownPhotos["tiles"],
): ReadonlyArray<Tile> => {
  const now = new Map<string, Tile>();

  for (const month of new Set([...photos.values()].map((photo) => photo.month))) {
    for (const tile of tiles.get(month)?.tiles ?? []) now.set(tile.id, tile);
  }

  return [...photos.values()].map((photo) => now.get(photo.id) ?? photo);
};

/** The way in and out of an open photo, whose address is the screen's with `?photo=` added. */
const useOpenPhoto = () => {
  const navigate = useNavigate();
  const router = useRouter();

  return useMemo(() => {
    const goTo = (photo: string | undefined, replace: boolean): void =>
      void navigate({
        to: ".",
        search: photo === undefined ? {} : { photo },
        replace,
        resetScroll: false,
      });

    return {
      open: (photo: string) => goTo(photo, false),
      show: (photo: string) => goTo(photo, true),
      /** Goes back to the screen, or to it for the first time from an address someone shared. */
      close: () => {
        if (router.history.canGoBack()) router.history.back();
        else goTo(undefined, true);
      },
    };
  }, [navigate, router]);
};

/**
 * One screen of photos: the grid, the bar for what is selected in it, and the open photo over it.
 *
 * @param photo - The id of the open photo, from the address.
 */
export function PhotosScreen({
  view,
  photo,
}: {
  readonly view: ViewName;
  readonly photo: string | undefined;
}) {
  const { list, shown } = usePhotoList(view);
  const [selection, setSelection] = useState<Selection>(NOTHING);
  const { open, show, close } = useOpenPhoto();
  const { months, tiles, failure } = shown;
  const onWant = useCallback((wants: ReadonlyArray<Want>) => list.want("grid", wants), [list]);
  const found = useMemo(() => findPhoto(tiles, photo), [tiles, photo]);
  const { Viewer, failure: viewerFailure } = useViewer(tiles.size > 0, photo);

  // The grid takes the photos that go out of the selection, and with none left there is no grid.
  if (months?.length === 0 && isPicking(selection)) setSelection(NOTHING);

  useUndoKey();

  return (
    <AppShell title={TITLES[view]} covered={isPicking(selection)}>
      {months === null && failure === null ? <WaitingPhotos /> : null}
      {months === null && failure !== null ? <FailedPhotos failure={failure} /> : null}
      {months?.length === 0 ? <NoPhotos view={view} /> : null}
      {months === null || months.length === 0 ? null : (
        <main>
          <Timeline
            months={months}
            tiles={tiles}
            onWant={onWant}
            selection={selection}
            onSelectionChange={setSelection}
            onOpen={({ id }) => open(id)}
            insetTop={TOP_BAR_HEIGHT}
            covered={photo !== undefined}
            at={found}
          />
          {failure === null ? null : <LoadTrouble failure={failure} />}
        </main>
      )}
      <SelectionBar
        selection={selection}
        onSelectionChange={setSelection}
        height={TOP_BAR_HEIGHT}
        actions={
          <SelectionActions
            view={view}
            tiles={asTheyAre(selection.photos, tiles)}
            onDone={() => setSelection(NOTHING)}
          />
        }
      />
      {Viewer === null ? null : (
        <Viewer
          view={view}
          photo={photo}
          listed={found?.tile ?? null}
          onShow={show}
          onClose={close}
        />
      )}
      {viewerFailure === null ? null : <LoadTrouble failure={viewerFailure} />}
    </AppShell>
  );
}
