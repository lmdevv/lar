import type { PictureFile, Tile } from "@lar-media/photos-core/tile";
import { Hourglass, ImageOff, Play } from "lucide-react-native";
import {
  memo,
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { Ref } from "react";
import { ActivityIndicator, PixelRatio, ScrollView, StyleSheet, View } from "react-native";
import type { NativeScrollEvent, NativeSyntheticEvent, ScrollViewInstance } from "react-native";

import { Icon } from "@/components/ui/icon";
import { Text } from "@/components/ui/text";
import { usePicture } from "@/library/pictures";

import { CloseUp, hasMore } from "./close-up";
import { Film } from "./film";
import type { FilmHandle } from "./film";
import { closerBy, closest } from "./flight";
import type { Rect } from "./flight";
import { LiveClip } from "./live-clip";
import { PhotoLayers } from "./photo-layers";
import type { OnTrouble } from "./trouble";
import { isOfNow, resized, scrollerOf, wholeAfter } from "./zooms";
import type { Sized, Zooms } from "./zooms";

const styles = StyleSheet.create({
  page: { position: "absolute", top: 0, bottom: 0, overflow: "hidden" },
  placed: { position: "absolute" },
  gone: { opacity: 0 },
});

/** What the viewer does to the photo that is open. */
export interface PageHandle {
  /** Zooms in around a point of the screen, or out again. */
  readonly zoomAt: (x: number, y: number) => void;
  /** Where the photo is on the screen now. */
  readonly rect: () => Rect;
  /** Plays the film, or pauses it. */
  readonly toggleFilm: () => void;
}

/** What plays on the open photo: its film, the clip of a Live Photo, or nothing. */
export type Playing =
  | { readonly kind: "film"; readonly file: PictureFile }
  | { readonly kind: "clip"; readonly file: PictureFile }
  | null;

/** What a photo with no picture has to say. */
function NoPicture({ tile }: { readonly tile: Tile }) {
  const isFailed = tile.state === "failed";

  return (
    <View pointerEvents="none" className="flex-1 items-center justify-center gap-3 px-8">
      <Icon icon={isFailed ? ImageOff : Hourglass} tone="muted" size="state" />
      <Text tone="muted" className="text-center">
        {isFailed ? "This one can’t be shown" : "Not ready yet"}
      </Text>
    </View>
  );
}

/**
 * What is over a video that does not play: the page itself hears the press. Once pressed it turns
 * until there is a film to play.
 */
function PlayMark({ isWaiting }: { readonly isWaiting: boolean }) {
  return (
    <View pointerEvents="none" className="absolute inset-0 items-center justify-center">
      {isWaiting ? (
        <ActivityIndicator size="large" color="#ffffff" accessibilityLabel="Loading" />
      ) : (
        <View className="h-18 w-18 items-center justify-center rounded-pill bg-black/50 pl-1">
          <Play size={32} color="#ffffff" fill="#ffffff" />
        </View>
      )}
    </View>
  );
}

/**
 * One photo on a page as large as the screen, which iOS's own scroll view zooms and pans. So a swipe
 * goes on to the next photo only from the edge of a zoomed one.
 *
 * iOS ends a drag as the view under the finger goes. So a finger touches nothing here but the page,
 * its scroll view, and the player, which all stay for as long as the photo is the kept one.
 *
 * @param place - Where the photo is on the page, whole.
 * @param isCurrent - Whether it is the photo in the middle.
 * @param isKept - Whether the pages last rested on it. It stays as it is until they rest again.
 * @param isGone - Whether there is no such photo any more. What the page says of it is over it.
 * @param isNear - Whether it is its turn to load its large picture.
 * @param isOpened - Whether it is the photo that was pressed, whose pictures come before all others.
 * @param original - Its own file, for the photo that is open alone.
 * @param isWaiting - Whether the person pressed Play and its film is not known yet.
 * @param zooms - Hears how it is zoomed.
 */
export const PhotoPage = memo(function PhotoPage({
  tile,
  left,
  width,
  height,
  place,
  isCurrent,
  isKept,
  isNear,
  isOpened,
  isGone,
  original,
  playing,
  isWaiting,
  zooms,
  onClipEnd,
  onClipTrouble,
  onTrouble,
  ref,
}: {
  readonly tile: Tile;
  readonly left: number;
  readonly width: number;
  readonly height: number;
  readonly place: Rect;
  readonly isCurrent: boolean;
  readonly isKept: boolean;
  readonly isNear: boolean;
  readonly isOpened: boolean;
  readonly isGone: boolean;
  readonly original: PictureFile | null;
  readonly playing: Playing;
  readonly isWaiting: boolean;
  readonly zooms: Zooms;
  readonly onClipEnd: () => void;
  readonly onClipTrouble: () => void;
  readonly onTrouble: OnTrouble;
  readonly ref?: Ref<PageHandle> | undefined;
}) {
  const scroller = useRef<ScrollViewInstance>(null);
  const film = useRef<FilmHandle>(null);
  const name = scrollerOf(tile.id, width, height);
  const [sized, setSized] = useState<Sized>({ width, height, turns: 0 });

  if (sized.width !== width || sized.height !== height) setSized(resized(sized, { width, height }));

  const isZoomed = useSyncExternalStore(zooms.subscribe, () => zooms.isIn(name));
  const large = usePicture(isNear ? tile.preview : null);
  const isLost = large.isOver && isCurrent;
  const isVideo = tile.kind === "video";
  const most = closest(place, tile, PixelRatio.get());
  // A photo that was zoomed into keeps its own pixels until the person goes on.
  const [isClose, setIsClose] = useState(false);

  if (isKept && isZoomed && !isClose) setIsClose(true);

  if (!isKept && isClose) setIsClose(false);

  const rect = (): Rect => {
    const { x, y, scale } = zooms.of(name);

    return zooms.isIn(name)
      ? { x: -x, y: -y, width: place.width * scale, height: place.height * scale }
      : place;
  };

  const zoomTo = (
    area: { x: number; y: number; width: number; height: number },
    isAnimated: boolean,
  ): void => scroller.current?.scrollResponderZoomTo({ ...area, animated: isAnimated }, isAnimated);

  // The whole page: iOS makes the area as large as fits, and a photo may have room on all its sides.
  const zoomOut = (isAnimated: boolean): void => zoomTo({ x: 0, y: 0, width, height }, isAnimated);

  useImperativeHandle(ref, () => ({
    rect,
    zoomAt: (x, y) => {
      if (isVideo || place.width === 0) return;

      if (zooms.isIn(name)) {
        zoomOut(true);

        return;
      }

      const scale = closerBy(place, { width, height }, most);
      const area = { width: width / scale, height: height / scale };

      // iOS keeps the area within the photo.
      zoomTo({ x: x - place.x - area.width / 2, y: y - place.y - area.height / 2, ...area }, true);
    },
    toggleFilm: () => film.current?.toggle(),
  }));

  const onScroll = ({ nativeEvent }: NativeSyntheticEvent<NativeScrollEvent>): void => {
    const { contentOffset, layoutMeasurement, zoomScale = 1 } = nativeEvent;

    if (!isOfNow(sized, layoutMeasurement)) return;

    zooms.tell(name, { scale: zoomScale, x: contentOffset.x, y: contentOffset.y });
  };

  useEffect(() => () => zooms.forget(name), [zooms, name]);

  const leave = useEffectEvent(() => {
    if (zooms.isIn(name)) zoomOut(false);
  });

  useEffect(() => {
    if (!isKept) leave();
  }, [isKept]);

  const tell = useEffectEvent(() =>
    onTrouble(
      "picture",
      isLost && !isGone
        ? { text: "This photo didn’t load", retry: large.isUnreadable ? null : large.retry }
        : null,
    ),
  );

  useEffect(() => {
    if (!isCurrent) return undefined;

    tell();

    return () => onTrouble("picture", null);
  }, [isCurrent, isLost, isGone, onTrouble]);

  const page = [styles.page, { left, width }, isGone ? styles.gone : null];

  if (place.width === 0) {
    return (
      <View style={page}>
        <NoPicture tile={tile} />
      </View>
    );
  }

  const layers = (
    <View pointerEvents="none" style={StyleSheet.absoluteFill}>
      <PhotoLayers tile={tile} large={isNear ? large : null} isFirst={isOpened} />
      {isClose && original !== null && hasMore(tile) ? (
        <CloseUp file={original} tile={tile} place={place} onTrouble={onTrouble} />
      ) : null}
      {playing?.kind === "clip" ? (
        <LiveClip
          key={`${playing.file.version}/${playing.file.rendition}`}
          file={playing.file}
          onEnd={onClipEnd}
          onTrouble={onClipTrouble}
        />
      ) : null}
    </View>
  );

  if (isVideo) {
    return (
      <View style={page}>
        <View
          style={[
            styles.placed,
            { left: place.x, top: place.y, width: place.width, height: place.height },
          ]}
        >
          {layers}
          {playing?.kind === "film" ? (
            <Film ref={film} file={playing.file} onTrouble={onTrouble} />
          ) : (
            <PlayMark isWaiting={isWaiting} />
          )}
        </View>
      </View>
    );
  }

  return (
    <View style={page}>
      <ScrollView
        ref={scroller}
        centerContent
        // A whole photo stays still under the finger that swipes it or pulls it down.
        alwaysBounceHorizontal={false}
        alwaysBounceVertical={false}
        minimumZoomScale={1}
        maximumZoomScale={most}
        zoomScale={wholeAfter(sized.turns)}
        showsHorizontalScrollIndicator={false}
        showsVerticalScrollIndicator={false}
        contentInsetAdjustmentBehavior="never"
        scrollsToTop={false}
        scrollEventThrottle={16}
        onScroll={onScroll}
        style={StyleSheet.absoluteFill}
        contentContainerStyle={{ width: place.width, height: place.height }}
      >
        {layers}
      </ScrollView>
    </View>
  );
});
