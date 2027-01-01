import type { PhotoDetail } from "@lar-media/photos-core/details";
import { orderOf, screenView } from "@lar-media/photos-core/lists";
import type { Tile } from "@lar-media/photos-core/tile";
import { nameOfTile } from "@lar-media/photos-core/tile-words";
import { useRouter, useSegments } from "expo-router";
import { CircleAlert, CloudOff } from "lucide-react-native";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { ReactNode } from "react";
import { AccessibilityInfo, StatusBar, StyleSheet, View, useWindowDimensions } from "react-native";
import type { AccessibilityActionEvent } from "react-native";
import {
  GestureDetector,
  useExclusiveGestures,
  useLongPressGesture,
  useSimultaneousGestures,
  useTapGesture,
} from "react-native-gesture-handler";
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import type { SharedValue } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";

import { usePhotoList } from "@/library/lists";
import { OutgoingNotice, isSaid, useOutgoing } from "@/outgoing/outgoing";
import { isFree, isInSheet } from "@/outgoing/sending";
import { useOffline } from "@/session/use-offline";
import { Notice } from "@/timeline/notice";

import { BottomBar, LiveButton, TopBar, useBarRoom } from "./bars";
import { FlightView } from "./flight-view";
import { cutTo, placeIn } from "./flight";
import type { Rect } from "./flight";
import { GONE, GonePage } from "./gone-page";
import { KeyPresses } from "./key-presses";
import type { Key } from "./key-presses";
import type { Opening, Place } from "./open-photo";
import { Pager, stepOf } from "./pager";
import type { PagerHandle } from "./pager";
import { PhotoPage } from "./photo-page";
import type { PageHandle, Playing } from "./photo-page";
import { playsFrom, playsOn } from "./plays";
import type { Plays } from "./plays";
import { beside, isAtPhoto, mayPlay, nextStrip, openStrip } from "./strip";
import type { Listed } from "./strip";
import { knownOf, targetOf } from "./target";
import { NO_TROUBLE, firstTrouble, troublesAfter } from "./trouble";
import type { OnTrouble } from "./trouble";
import { DRIFT, FADE, barsLeft, useFlight } from "./use-flight";
import type { Flight } from "./use-flight";
import { useSend } from "./use-send";
import { useShown } from "./use-shown";
import { makeZooms, scrollerOf } from "./zooms";

/** How long a finger rests on a Live Photo until it plays. */
const HOLD_MS = 250;

/** How far from the middle of a video a press still plays it. */
const PLAY_REACH = 60;

const styles = StyleSheet.create({
  hole: { position: "absolute" },
  dark: { backgroundColor: "#000000" },
});

/** The keys the viewer hears. */
const KEYS: ReadonlyArray<Key> = ["left", "right", "escape", "space"];

const SHELF_WORDS = {
  timeline: null,
  missing: null,
  archive: "Archived",
  trash: "In the trash",
} as const;

/** Where the photo is now, if not in the timeline any more. */
const statusOf = (detail: PhotoDetail | null): string | null =>
  detail?.seenIn === "place" ? SHELF_WORDS[detail.shelf] : null;

/** The empty square the open photo is from, where the grid is seen. */
function Hole({ place }: { readonly place: Place | null }) {
  const cut = place === null ? null : cutTo(place.square, place.from, place.to);

  if (cut === null) return null;

  return (
    <View
      pointerEvents="none"
      className="bg-surface"
      style={[styles.hole, { left: cut.x, top: cut.y, width: cut.width, height: cut.height }]}
    />
  );
}

/** A page. Those beside the open one are nothing to VoiceOver, and unseen while it is pulled. */
function Beside({
  isCurrent,
  pullY,
  children,
}: {
  readonly isCurrent: boolean;
  readonly pullY: SharedValue<number>;
  readonly children: ReactNode;
}) {
  const style = useAnimatedStyle(() => ({
    opacity: isCurrent || Math.abs(pullY.get()) < 1 ? 1 : 0,
  }));

  return (
    <Animated.View
      pointerEvents="box-none"
      accessibilityElementsHidden={!isCurrent}
      style={[StyleSheet.absoluteFill, style]}
    >
      {children}
    </Animated.View>
  );
}

/**
 * The open photo over its screen, on black in either theme: one at a time, with those beside it a
 * swipe away. It grows out of its square in the grid, and closes into the square of the photo that
 * is open by then.
 *
 * @param place - Where the photo's square was as it was pressed.
 * @param isStill - Whether the person asked for less motion, so it fades instead.
 * @param onClosed - Hears that it is away.
 */
export function Viewer({
  opening: { view, tile: opened, grid },
  place: openedAt,
  isStill,
  onClosed,
}: {
  readonly opening: Opening;
  readonly place: Place | null;
  readonly isStill: boolean;
  readonly onClosed: () => void;
}) {
  const { width, height } = useWindowDimensions();
  const bars = useBarRoom();
  const router = useRouter();
  const isInformed = useSegments().includes("photo-details");
  const isOffline = useOffline();
  const { sending } = useOutgoing();
  /** The pages stand still under the share sheet, also for a finger that had them as it came. */
  const isUnderSheet = isInSheet(sending);
  const { list, shown } = usePhotoList(view);
  const pager = useRef<PagerHandle>(null);
  const page = useRef<PageHandle>(null);

  const placed = (tile: Tile): Rect => placeIn({ width, height }, bars, tile);

  const listed = useMemo<Listed>(
    () => ({
      months: shown.months ?? [],
      tiles: shown.tiles,
      order: orderOf(screenView(view)),
    }),
    [shown.months, shown.tiles, view],
  );

  const [strip, tell] = useReducer(nextStrip, opened, (at) => openStrip(listed, at));
  const [isMoving, setIsMoving] = useState(false);
  const [sized, setSized] = useState({ width, listed });

  if (sized.width !== width || sized.listed !== listed) {
    setSized({ width, listed });

    if (sized.listed !== listed) tell({ kind: "changed", listed, isAtRest: !isMoving });

    if (sized.width !== width) tell({ kind: "turned" });
  }

  const { at } = strip;
  const wanted = JSON.stringify(strip.wants);
  const want = useEffectEvent(() => list.want("viewer", strip.wants));

  useEffect(() => want(), [wanted, list]);
  useEffect(() => () => list.want("viewer", []), [list]);

  /** What the person plays, by its photo. */
  const [plays, setPlays] = useState<Plays | null>(null);
  const [troubles, setTroubles] = useState(NO_TROUBLE);

  const tellTrouble = useCallback<OnTrouble>(
    (part, trouble) => setTroubles((now) => troublesAfter(now, part, trouble)),
    [],
  );

  /**
   * The photo the pages last rested on, which is all the server is asked about. Its page stays as
   * it is until they rest again, since the finger that swipes it may be on it.
   */
  const [restedOn, setRestedOn] = useState(at);

  if (!isMoving && restedOn !== at) {
    setRestedOn(at);

    if (restedOn.id !== at.id) tellTrouble("clip", null);
  }

  const isRested = restedOn.id === at.id;

  const { detail, isGone } = useShown(
    restedOn.id,
    (["after", "before"] as const).flatMap((way) => beside(strip, way)?.id ?? []),
  );

  const kept = knownOf(restedOn.id, detail);

  /** The photo that is gone; null for none. Its page goes as the pages rest. */
  const [away, setAway] = useState<string | null>(null);
  const goneNow = isGone ? restedOn.id : null;

  if (!isMoving && away !== goneNow) setAway(goneNow);

  const target = targetOf(at.id, kept, away);
  const { files, isGone: isAway } = target;

  const [zooms] = useState(makeZooms);
  const scroller = scrollerOf(at.id, width, height);
  const isZoomed = useSyncExternalStore(zooms.subscribe, () => zooms.isIn(scroller));
  const [isQuiet, setIsQuiet] = useState(false);
  const isPlayed = plays?.id === at.id;
  const clip = files?.clip ?? null;

  const stillOn = playsOn(plays, mayPlay(strip));

  const playsNow =
    stillOn?.id === restedOn.id ? playsFrom(stillOn, kept.files?.[stillOn.kind] ?? null) : stillOn;

  if (playsNow !== plays) setPlays(playsNow);

  /** What plays on the page of the photo they last rested on. */
  const playingOf = (): Playing => {
    if (plays === null || plays.file === null || plays.id !== restedOn.id) return null;

    if (away === plays.id || (plays.kind === "clip" && isZoomed)) return null;

    return { kind: plays.kind, file: plays.file };
  };

  const playing = playingOf();
  const isFilm = at.kind === "video";
  const isFilmOn = isPlayed && playing?.kind === "film";
  /** Whether the person pressed Play before there is a film. It begins by itself once there is. */
  const isWaiting = isPlayed && plays.kind === "film" && plays.file === null;

  const {
    phase,
    isOpen,
    isPulled,
    hole,
    flight,
    progress,
    landed,
    dark,
    pullY,
    pull,
    close,
    ...styled
  } = useFlight({
    begin: { tile: opened, whole: placed(opened), place: openedAt },
    now: {
      tile: at,
      rect: () => page.current?.rect() ?? placed(at),
      place: () => (isAway ? null : grid.placeOf(at)),
    },
    frame: { width, height },
    isStill,
    canPull: !isZoomed && !isMoving && !isUnderSheet,
    onClosed,
  });

  const { canSend, send } = useSend(
    phase === "closing" ? null : target,
    goneNow,
    isMoving || isPulled || !isAtPhoto(strip),
  );

  // The grid goes along under the viewer, so a photo closes into its square wherever that was.
  const follow = useEffectEvent(() => {
    if (at.id !== opened.id || at.takenAt !== opened.takenAt || strip.jumps > 0) grid.reveal(at);
  });

  // A photo whose date changes has its square elsewhere.
  useEffect(() => follow(), [restedOn.id, restedOn.takenAt]);

  const hold = (from: number): void => {
    setIsMoving(true);
    tell({ kind: "held", at: from });
  };

  const move = (slot: number): void => {
    setIsMoving(true);
    tell({ kind: "moved", to: slot });
  };

  const rest = (): void => {
    setIsMoving(false);
    tell({ kind: "rested" });
  };

  const turn = (by: number): void => {
    if (!isOpen) return;

    pager.current?.turnBy(by, !isStill);
  };

  const play = (): void => {
    tellTrouble("clip", null);

    if (isFilm && at.state !== "failed") {
      setPlays({ id: at.id, kind: "film", file: files?.film ?? null });
    } else if (at.live && clip !== null) {
      setPlays({ id: at.id, kind: "clip", file: clip });
    }
  };

  const stop = (): void => setPlays(null);

  const press = (x: number, y: number): void => {
    const { x: left, y: top, width: wide, height: high } = placed(at);

    const isOnPlay =
      isFilm && wide > 0 && Math.hypot(x - left - wide / 2, y - top - high / 2) < PLAY_REACH;

    if (isOnPlay) play();
    else setIsQuiet((last) => !last);
  };

  const zoomAt = (x: number, y: number): void => page.current?.zoomAt(x, y);

  const inform = (): void => {
    router.push({ pathname: "/photo-details", params: { photo: target.photo } });
  };

  const pressKey = (key: Key): void => {
    if (key === "left") turn(-1);
    else if (key === "right") turn(1);
    else if (key === "escape") close();
    else if (isFilmOn) page.current?.toggleFilm();
    else if (isPlayed) stop();
    else play();
  };

  const zoomTap = useTapGesture({
    enabled: isOpen && !isFilm && !isMoving,
    numberOfTaps: 2,
    maxDistance: DRIFT,
    onActivate: ({ x, y }) => {
      "worklet";
      scheduleOnRN(zoomAt, x, y);
    },
  });

  const tap = useTapGesture({
    enabled: isOpen && !isFilmOn && !isMoving,
    maxDistance: DRIFT,
    maxDuration: HOLD_MS,
    onActivate: ({ x, y }) => {
      "worklet";
      scheduleOnRN(press, x, y);
    },
  });

  const rests = useLongPressGesture({
    enabled: isOpen && at.live && clip !== null && !isZoomed && !isMoving,
    minDuration: HOLD_MS,
    maxDistance: DRIFT,
    onActivate: () => {
      "worklet";
      scheduleOnRN(play);
    },
    onDeactivate: () => {
      "worklet";
      scheduleOnRN(stop);
    },
  });

  const taps = useExclusiveGestures(zoomTap, tap);
  const gesture = useSimultaneousGestures(pull, rests, taps);

  const areBarsShown = phase !== "closing" && (!isQuiet || isFilmOn);
  const barsShown = useSharedValue(0);

  useEffect(() => {
    barsShown.set(withTiming(areBarsShown ? 1 : 0, FADE));
  }, [areBarsShown, barsShown]);

  const barsStyle = useAnimatedStyle(() => ({
    opacity: barsShown.get() * barsLeft(dark, pullY),
  }));

  const name = isAway ? GONE : nameOfTile(at);
  const said = useRef(name);

  // VoiceOver stays on the photo while another one comes in its place, and says nothing of that.
  useEffect(() => {
    if (said.current === name) return;

    said.current = name;
    AccessibilityInfo.announceForAccessibility(name);
  }, [name]);

  const act = ({ nativeEvent: { actionName } }: AccessibilityActionEvent): void => {
    if (actionName === "next") turn(1);
    else if (actionName === "previous") turn(-1);
    else play();
  };

  const notYet =
    isWaiting && target.detail !== null
      ? { text: "This video isn’t ready to play yet", retry: null }
      : null;

  const notice = isAway || !isRested ? null : (firstTrouble(troubles) ?? notYet);
  const step = stepOf(width);

  // What is on its way out of the viewer is drawn by the flight; at rest the flight waits under it.
  const flown: Flight | null =
    phase === "open"
      ? isMoving || isAway
        ? null
        : { tile: at, whole: placed(at), square: null }
      : flight;

  return (
    <Animated.View
      accessibilityViewIsModal
      onAccessibilityEscape={close}
      pointerEvents={phase === "closing" ? "none" : "auto"}
      style={[StyleSheet.absoluteFill, styled.allStyle]}
    >
      {phase === "closing" ? null : (
        <StatusBar
          barStyle="light-content"
          hidden={!areBarsShown}
          animated
          showHideTransition="fade"
        />
      )}
      <KeyPresses
        keys={KEYS}
        isActive={isOpen && !isInformed && isFree(sending)}
        onKey={pressKey}
      />
      <Hole place={hole} />
      <Animated.View style={[StyleSheet.absoluteFill, styles.dark, styled.darkStyle]} />
      <GestureDetector gesture={gesture}>
        <Animated.View style={[StyleSheet.absoluteFill, styled.stageStyle]}>
          <View
            // React Native makes a view of it only for some props, and this one changes in the middle
            // of a swipe. The pages would get another parent then, and iOS would end the swipe.
            collapsable={false}
            accessibilityElementsHidden={!isFilmOn}
            style={StyleSheet.absoluteFill}
          >
            <Pager
              ref={pager}
              strip={strip}
              width={width}
              canTurn={isOpen && !isUnderSheet}
              onHold={hold}
              onMove={move}
              onRest={rest}
            >
              {strip.pages.map(({ slot, tile }) => {
                const isCurrent = tile.id === at.id;
                const isKept = tile.id === restedOn.id;

                return (
                  <Beside key={tile.id} isCurrent={isCurrent} pullY={pullY}>
                    <PhotoPage
                      ref={isCurrent ? page : undefined}
                      tile={tile}
                      left={slot * step}
                      width={width}
                      height={height}
                      place={placed(tile)}
                      isCurrent={isCurrent}
                      isNear={Math.abs(slot - strip.slot) <= 1}
                      isOpened={tile.id === opened.id}
                      isGone={tile.id === away}
                      isKept={isKept}
                      original={isKept ? (kept.files?.original ?? null) : null}
                      playing={isKept ? playing : null}
                      isWaiting={isCurrent && isWaiting}
                      zooms={zooms}
                      onClipEnd={stop}
                      onClipTrouble={() => {
                        stop();
                        tellTrouble("clip", { text: "This clip can’t play here", retry: null });
                      }}
                      onTrouble={tellTrouble}
                    />
                    {tile.id === away ? <GonePage left={slot * step} width={width} /> : null}
                  </Beside>
                );
              })}
            </Pager>
          </View>
          {isFilmOn ? null : (
            <View
              accessible
              accessibilityRole="image"
              accessibilityLabel={name}
              accessibilityState={{ busy: isWaiting }}
              accessibilityActions={[
                { name: "next", label: "Next photo" },
                { name: "previous", label: "Previous photo" },
                ...(isFilm && at.state !== "failed" ? [{ name: "play", label: "Play" }] : []),
                ...(clip === null ? [] : [{ name: "play", label: "Play Live Photo" }]),
              ]}
              onAccessibilityAction={act}
              onAccessibilityTap={() => {
                if (isFilm) play();
                else setIsQuiet((last) => !last);
              }}
              pointerEvents="none"
              style={[StyleSheet.absoluteFill, { top: bars.top, bottom: bars.bottom }]}
            />
          )}
        </Animated.View>
      </GestureDetector>
      {flown === null || flown.whole.width === 0 ? null : (
        <FlightView
          key={flown.tile.id}
          tile={flown.tile}
          laid={placed(flown.tile)}
          whole={flown.whole}
          square={flown.square}
          progress={progress}
          landed={landed}
        />
      )}
      <Animated.View
        pointerEvents={areBarsShown ? "box-none" : "none"}
        accessibilityElementsHidden={!areBarsShown}
        style={[StyleSheet.absoluteFill, barsStyle]}
      >
        <TopBar tile={at} status={statusOf(target.detail)} onClose={close} />
        {at.live && clip !== null && !isZoomed ? (
          <LiveButton isPlaying={playing !== null} onPress={playing === null ? play : stop} />
        ) : null}
        <BottomBar
          canSend={canSend}
          canInform={!isAway}
          onShare={() => send("share")}
          onInform={inform}
          onSave={() => send("save")}
        />
      </Animated.View>
      {isSaid(sending) ? (
        <OutgoingNotice bottom={bars.bottom + DRIFT} />
      ) : notice !== null ? (
        <Notice
          icon={CircleAlert}
          text={notice.text}
          bottom={bars.bottom + DRIFT}
          action={notice.retry === null ? null : { label: "Try again", onPress: notice.retry }}
        />
      ) : isOffline ? (
        <Notice icon={CloudOff} text="Reconnecting" bottom={bars.bottom + DRIFT} />
      ) : null}
    </Animated.View>
  );
}
