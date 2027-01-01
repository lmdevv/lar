import { monthOf } from "@lar-media/photos-core/neighbors";
import type { Spot, Tile } from "@lar-media/photos-core/tile";
import { useCallback, useLayoutEffect, useMemo, useRef } from "react";
import type { RefObject } from "react";
import { useTapGesture } from "react-native-gesture-handler";
import type { TapGesture } from "react-native-gesture-handler";
import type { ViewInstance } from "react-native";
import { scheduleOnRN } from "react-native-worklets";

import type { PhotoGrid } from "@/viewer/open-photo";

import { cornerOfPhoto, sideOf, tileAt } from "./grid";
import type { Seen, View, ViewEvent } from "./view";

/** How soon after the last scroll a finger comes down to stop it, and not to press a photo. */
const STOPS_MS = 80;

/** How far a finger moves at most in a press. */
const DRIFT = 10;

const spotOf = (tile: Tile): Spot => ({ id: tile.id, month: monthOf(tile) });

/** What presses on the grid come to. */
interface Presses {
  readonly gesture: TapGesture;
  /** For the view in the grid that stands at its `shift`, which tells where the grid is. */
  readonly mark: RefObject<ViewInstance | null>;
  /** To call with each scroll: a finger that stops one presses nothing. */
  readonly moved: () => void;
  /** Opens a photo, as VoiceOver does. */
  readonly open: (tile: Tile) => void;
}

/**
 * Opens the photo a person presses, and finds its square for it as long as it is open. One gesture
 * hears the whole grid, since it has hundreds of photos.
 */
export const usePresses = ({
  view,
  seen,
  tell,
  onOpen,
}: {
  readonly view: View | null;
  readonly seen: () => Seen;
  readonly tell: (event: ViewEvent) => void;
  readonly onOpen: (tile: Tile, grid: PhotoGrid) => void;
}): Presses => {
  const last = useRef(0);
  const isStop = useRef(false);
  const now = useRef(view);
  const mark = useRef<ViewInstance>(null);

  useLayoutEffect(() => {
    now.current = view;
  }, [view]);

  /** Where the grid's first row would be on the screen. The view answers at once. */
  const topOnScreen = useCallback((): number | null => {
    let top: number | null = null;

    mark.current?.measureInWindow((_, y) => {
      top = y - (now.current?.shift ?? 0);
    });

    return top;
  }, []);

  const grid = useMemo<PhotoGrid>(
    () => ({
      reveal: (tile) => tell({ kind: "revealed", photo: spotOf(tile), seen: seen() }),
      placeOf: (tile) => {
        const { current: shown } = now;
        const corner = shown === null ? null : cornerOfPhoto(shown.grid, spotOf(tile));

        const start = topOnScreen();

        if (shown === null || corner === null || start === null) return null;

        const { bar, foot, height } = shown.given;
        const side = sideOf(shown.grid.ruling);
        const top = start + corner.top;
        const to = height - foot;

        return top + side <= bar || top >= to
          ? null
          : { square: { x: corner.left, y: top, width: side, height: side }, from: bar, to };
      },
    }),
    [tell, seen, topOnScreen],
  );

  const open = useCallback((tile: Tile): void => onOpen(tile, grid), [onOpen, grid]);

  const begin = (): void => {
    isStop.current = performance.now() - last.current < STOPS_MS;
  };

  const press = (x: number, y: number): void => {
    const start = topOnScreen();

    const tile =
      now.current === null || start === null ? null : tileAt(now.current.grid, x, y - start);

    if (tile !== null && !isStop.current) open(tile);
  };

  const gesture = useTapGesture({
    maxDistance: DRIFT,
    onBegin: () => {
      "worklet";
      scheduleOnRN(begin);
    },
    onActivate: ({ absoluteX, absoluteY, numberOfPointers }) => {
      "worklet";

      // Two fingers that come down as one and go soon are a short pinch, which iOS hears as a tap
      // too. Fingers that come one after the other are no tap to it.
      if (numberOfPointers > 1) return;

      scheduleOnRN(press, absoluteX, absoluteY);
    },
  });

  return {
    gesture,
    mark,
    moved: () => {
      last.current = performance.now();
    },
    open,
  };
};
