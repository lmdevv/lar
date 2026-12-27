import { useNavigate, useRouter } from "@tanstack/react-router";
import { useCallback, useMemo, useState } from "react";
import type { ReactNode } from "react";

import { mayFill } from "@/library/album";
import { orderOf, usePhotoList } from "@/library/lists";
import type { PhotosView } from "@/library/lists";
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

/** The photos of a screen in a number. */
interface Count {
  readonly count: number;
  /** Whether that is all of them, and none is still to load. */
  readonly isAll: boolean;
}

/**
 * One view of photos: the grid, the bar for what is selected in it, and the open photo over it.
 *
 * @param photo - The id of the open photo, from the address.
 * @param renderOver - What the screen has over its photos, which scrolls away with them.
 */
export function PhotosScreen({
  view,
  photo,
  renderOver,
}: {
  readonly view: PhotosView;
  readonly photo: string | undefined;
  readonly renderOver?: (photos: Count) => ReactNode;
}) {
  const { list, shown } = usePhotoList(view);
  const [selection, setSelection] = useState<Selection>(NOTHING);
  const { open, show, close } = useOpenPhoto();
  const { months, tiles, failure } = shown;
  const { album } = view;
  const count = months?.reduce((sum, month) => sum + month.count, 0) ?? 0;
  const isAll = months?.every(({ month }) => tiles.get(month)?.done === true) ?? false;
  const onWant = useCallback((wants: ReadonlyArray<Want>) => list.want("grid", wants), [list]);
  const found = useMemo(() => findPhoto(tiles, photo), [tiles, photo]);
  const { Viewer, failure: viewerFailure } = useViewer(tiles.size > 0, photo);

  const selectable = album === null || mayFill(album);

  // The grid takes the photos that go out of the selection, and with none left there is no grid. An
  // album that is only to look at from now on has nothing to select for.
  if ((months?.length === 0 || !selectable) && isPicking(selection)) setSelection(NOTHING);

  useUndoKey();

  return (
    <AppShell title={album === null ? TITLES[view.name] : undefined} covered={isPicking(selection)}>
      {/* The date scrubber lies over the page's edge: this wide for a finger, and under a mouse. */}
      <div className="pr-9 pointer-fine:pr-16">{renderOver?.({ count, isAll })}</div>
      {months === null && failure === null ? <WaitingPhotos /> : null}
      {months === null && failure !== null ? <FailedPhotos failure={failure} /> : null}
      {months?.length === 0 ? <NoPhotos view={view} /> : null}
      {months === null || months.length === 0 ? null : (
        <main>
          <Timeline
            months={months}
            tiles={tiles}
            onWant={onWant}
            order={orderOf(view)}
            selection={selection}
            onSelectionChange={setSelection}
            selectable={selectable}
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
