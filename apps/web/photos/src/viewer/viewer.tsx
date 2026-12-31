import { photoIn } from "@lar-media/photos-core/details";
import { orderOf } from "@lar-media/photos-core/lists";
import type { PhotosView } from "@lar-media/photos-core/lists";
import { neighborsOf } from "@lar-media/photos-core/neighbors";
import { fileOf } from "@lar-media/photos-core/row";
import type { Order, PictureFile, Tile } from "@lar-media/photos-core/tile";
import { nameOfTile } from "@lar-media/photos-core/tile-words";
import { usePlatform } from "@lar-media/sdk/react";
import { CalmState } from "@lar-media/ui/components/calm-state";
import { Dialog, DialogContent } from "@lar-media/ui/components/dialog";
import { keepsShortcutsProps } from "@lar-media/ui/lib/focus-policy";
import { cn } from "@lar-media/ui/lib/utils";
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  CircleDotDashedIcon,
  SquareIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, RefObject } from "react";

import { usePhotoList } from "@/library/lists";
import { IconAction } from "@/view/icon-action";
import { toasts } from "@/view/toasts";

import { Details } from "./details";
import { Film } from "./film";
import type { FilmHandle } from "./film";
import { LiveClip } from "./live-clip";
import { Slide } from "./slide";
import { usePresses } from "./use-presses";
import type { AtRest } from "./use-presses";
import { useQuiet } from "./use-quiet";
import { useShown } from "./use-shown";
import { BETWEEN, SLIDE_MS, useStage } from "./use-stage";
import type { Way } from "./use-stage";
import { useViewerKeys } from "./use-viewer-keys";
import { ViewerBar } from "./viewer-bar";
import { WHOLE, boxIn } from "./zoom";

/** The kinds of photo files every browser draws, whose own pixels show once zoomed into. */
const DRAWN = /\.(?:avif|gif|jpe?g|png|webp)$/iu;

const NONE: ReadonlySet<string> = new Set();

const GONE = {
  everywhere: "This photo is gone",
  album: "This photo isn't in the album",
} as const;

/** How dark the page is under a photo pulled down to close, at its least. */
const LEAST_DARK = 0.4;

/** What a viewer's address and its screen tell it. */
interface ViewerProps {
  readonly view: PhotosView;
  /** The open photo's id; undefined while none is open. */
  readonly photo: string | undefined;
  /** The open photo as the screen's list has it; null while the list doesn't. */
  readonly listed: Tile | null;
  /** Goes to another photo in place of this one. */
  readonly onShow: (id: string) => void;
  readonly onClose: () => void;
}

const NEWER = "Newer photo";

const OLDER = "Older photo";

/** What the ways on from a photo are called, by the order the photos are in. */
const TURNS = {
  newest: { before: NEWER, after: OLDER },
  oldest: { before: OLDER, after: NEWER },
} as const satisfies Record<Order, Record<Way, string>>;

/**
 * The two ways on from a photo, at the sides of the stage. Where a finger swipes instead they are
 * drawn only with the focus, and small: a screen reader presses the middle of one, and a finger is
 * mostly beside them.
 */
function Turns({
  order,
  has,
  quiet,
  onTurn,
}: {
  readonly order: Order;
  readonly has: (way: Way) => boolean;
  readonly quiet: boolean;
  readonly onTurn: (way: Way) => void;
}) {
  return (["before", "after"] as const).map((way) =>
    has(way) ? (
      <button
        key={way}
        type="button"
        data-turn
        aria-label={TURNS[order][way]}
        data-quiet={quiet || undefined}
        onClick={() => onTurn(way)}
        className={cn(
          "absolute inset-y-24 z-10 flex w-20 cursor-pointer items-center justify-center transition-opacity duration-200 data-quiet:opacity-0 focus-visible:opacity-100 pointer-coarse:inset-y-auto pointer-coarse:top-1/2 pointer-coarse:size-11 pointer-coarse:-translate-y-1/2 pointer-coarse:not-focus-visible:opacity-0",
          way === "before" ? "left-0" : "right-0",
        )}
      >
        <span className="flex size-11 items-center justify-center rounded-pill bg-dark-bg/50">
          {way === "before" ? (
            <ChevronLeftIcon className="size-6" strokeWidth={1.75} aria-hidden />
          ) : (
            <ChevronRightIcon className="size-6" strokeWidth={1.75} aria-hidden />
          )}
        </span>
      </button>
    ) : null,
  );
}

/**
 * What plays the clip of a Live Photo, and stops it. It is over the photo, as the bar has no room for
 * more on a small phone, and under the bar, as messages are at the bottom. A drag that starts on it is
 * the photo's.
 */
function PlayLive({
  playing,
  quiet,
  onPress,
}: {
  readonly playing: boolean;
  readonly quiet: boolean;
  readonly onPress: () => void;
}) {
  const Icon = playing ? SquareIcon : CircleDotDashedIcon;

  return (
    <IconAction
      // Another name, so the second half of a double click doesn't stop what the first began.
      name={playing ? "Stop" : "Play Live Photo"}
      icon={Icon}
      onPress={onPress}
      className={cn(
        "absolute top-[calc(max(0.25rem,env(safe-area-inset-top))+3rem)] left-2 z-30 size-11 bg-dark-bg/50 transition-opacity duration-200 hover:bg-dark-bg/70 focus-visible:pointer-events-auto focus-visible:opacity-100",
        quiet && "pointer-events-none opacity-0",
      )}
    />
  );
}

/** One open photo, with the ones beside it ready at its sides. */
function OpenPhoto({
  view,
  photo,
  listed,
  onShow,
  onClose,
  open,
  popup,
  dim,
  presses,
}: ViewerProps & {
  readonly photo: string;
  /** Whether it is still open, and not on its way out. */
  readonly open: boolean;
  /** The dialog the photo is in. */
  readonly popup: RefObject<HTMLDivElement | null>;
  /** The page's cover, which lightens as the photo is pulled down. */
  readonly dim: RefObject<HTMLDivElement | null>;
  /** Where it says whether it is at rest, for the viewer's presses. */
  readonly presses: RefObject<AtRest>;
}) {
  const { photos } = usePlatform();
  const { list, shown } = usePhotoList(view);
  const { album } = view;
  const order = orderOf(view);
  const film = useRef<FilmHandle>(null);
  const [informed, setInformed] = useState(false);
  const { quiet, toggle } = useQuiet(informed);

  const { tile, detail, gone: goneFrom } = useShown(listed, photo, album);

  /** The photos whose change is on its way, which takes them off the list. */
  const [leaving, setLeaving] = useState(NONE);

  const beside = useMemo(
    () =>
      tile === null || shown.months === null
        ? { before: undefined, after: undefined, wants: [] }
        : neighborsOf(shown.months, shown.tiles, order, tile, leaving),
    [shown.months, shown.tiles, order, tile, leaving],
  );

  const wanted = JSON.stringify(beside.wants);
  const sayWants = useEffectEvent(() => list.want("viewer", beside.wants));

  useEffect(() => sayWants(), [wanted, list]);
  useEffect(() => () => list.want("viewer", []), [list]);

  // What the next photo's bar and film need is then there when it opens.
  const nextIds = JSON.stringify(
    [beside.after, beside.before].flatMap((next) => (next ? [next.id] : [])),
  );

  const preload = useEffectEvent(() => {
    for (const next of [beside.after, beside.before]) {
      if (next) void photos.assets.get.preload(photoIn(next.id, album));
    }
  });

  useEffect(() => preload(), [nextIds]);

  const has = (way: Way): boolean => Boolean(beside[way]);

  const turnTo = (way: Way): void => {
    const next = beside[way];

    // A photo still on its way in as the viewer closes stays out.
    if (open && next) onShow(next.id);
  };

  /** The photo whose change leaves the list without it, while the one to go on to isn't known. */
  const [left, setLeft] = useState<string | null>(null);

  // What the person takes out themselves makes way for the next photo, and is not said to be gone.
  const gone = left === photo || leaving.has(photo) ? null : goneFrom;

  const leave = (change: Promise<void>): void => {
    const passOver = async (): Promise<void> => {
      setLeaving((last) => new Set([...last, photo]));
      await change;
      setLeaving((last) => new Set([...last].filter((id) => id !== photo)));
    };

    void passOver();
    setLeft(photo);
  };

  /** Goes on from the photo that left, once the one to go on to is known. */
  const goOn = useEffectEvent(() => {
    // The person went on by themselves.
    if (left !== photo) setLeft(null);

    if (!open || left !== photo) return;

    const next = beside.after ?? beside.before;

    if (!next && (beside.after === undefined || beside.before === undefined)) return;

    setLeft(null);

    if (next) onShow(next.id);
    else onClose();
  });

  useLayoutEffect(() => {
    if (left !== null) goOn();
  }, [left, photo, beside, open]);

  const isFilm = tile?.kind === "video";

  const { stage, frame, zoom, pull, atRest, zoomBy, moveBy, handlers } = useStage(
    photo,
    tile === null || isFilm ? { width: 0, height: 0 } : tile,
    {
      has,
      onTurn: turnTo,
      onClose,
      onTap: (pointerType) => {
        if (pointerType !== "mouse") toggle();
        else film.current?.toggle();
      },
    },
  );

  useLayoutEffect(() => {
    presses.current = open && atRest ? photo : null;

    return () => {
      presses.current = undefined;
    };
  }, [presses, open, atRest, photo]);

  useViewerKeys({ open, frame, zoom, informed, onInform: setInformed, turnTo, moveBy, zoomBy });

  // The button with the focus can go, as with the details or at either end; the viewer then has it.
  useEffect(() => {
    if (open && document.activeElement === document.body) {
      popup.current?.focus({ preventScroll: true });
    }
  });

  useEffect(() => {
    if (dim.current === null) return;

    const pulled = frame.height === 0 ? 0 : pull.y / frame.height;

    dim.current.style.opacity = String(Math.max(LEAST_DARK, 1 - pulled));
  }, [dim, pull.y, frame.height]);

  const albumId = album?.id ?? null;

  const original =
    detail === null ? null : fileOf(detail, "original", detail.seals.original, albumId);

  const filmFile =
    detail === null ? null : (fileOf(detail, "play", detail.seals.play, albumId) ?? original);

  const clip = detail?.clip ?? null;

  /** One of the clip's files, which the album that lends the photo lends too. */
  const clipFile = (rendition: "play" | "original"): PictureFile | null =>
    detail === null || clip === null
      ? null
      : fileOf({ ...clip, inVault: detail.inVault }, rendition, clip.seals[rendition], albumId);

  const clipOriginal = clipFile("original");
  const liveFile = clipFile("play") ?? clipOriginal;
  const isWhole = atRest && zoom.scale === 1;

  /** The photo whose clip plays; null once it is over, or the photo is moved, zoomed, or left. */
  const [live, setLive] = useState<string | null>(null);
  const isLive = live === photo && open && isWhole && liveFile !== null;

  if (live !== null && !isLive) setLive(null);

  const closeUp =
    detail?.seenIn === "place" && !isFilm && DRAWN.test(detail.name) ? original : null;

  const box = tile === null ? null : boxIn(frame, tile);

  /** Of these photos, the ones whose large picture is drawn. The open one's comes first. */
  const [drawn, setDrawn] = useState<ReadonlySet<string>>(NONE);
  const isDrawn = tile === null || tile.preview === null || drawn.has(tile.id);

  const slides = [
    { at: -1, slide: beside.before ?? null },
    { at: 0, slide: tile },
    { at: 1, slide: beside.after ?? null },
  ].flatMap(({ at, slide }) => (slide === null ? [] : [{ at, slide }]));

  const onDrawn = (id: string): void =>
    setDrawn(
      (last) =>
        new Set([id, ...slides.flatMap(({ slide }) => (last.has(slide.id) ? slide.id : []))]),
    );

  /** Where a photo is: in the middle, or past a side, and moved with the finger. */
  const placed = (at: number): CSSProperties => ({
    transform: `translate(${at * (frame.width + BETWEEN) + pull.x}px, ${at === 0 ? pull.y : 0}px)`,
    transitionDuration: pull.sliding ? `${SLIDE_MS}ms` : "0ms",
  });

  return (
    <div className="flex size-full max-sm:flex-col">
      <div className="relative min-h-0 min-w-0 grow">
        <p role="status" className="sr-only">
          {gone !== null ? GONE[gone] : tile === null ? "" : nameOfTile(tile)}
        </p>
        <div
          ref={stage}
          {...handlers}
          data-slot="stage"
          className={cn(
            "absolute inset-0 touch-none overflow-clip select-none",
            quiet && "cursor-none",
          )}
        >
          {gone !== null ? (
            <div className="flex size-full items-center px-4">
              <CalmState title={GONE[gone]} />
            </div>
          ) : (
            slides.map(({ at, slide }) => (
              <div
                key={slide.id}
                aria-hidden={at !== 0}
                className="absolute inset-0 flex items-center justify-center transition-transform ease-out"
                style={placed(at)}
              >
                <Slide
                  tile={slide}
                  frame={frame}
                  zoom={at === 0 ? zoom : WHOLE}
                  closeUp={at === 0 ? closeUp : null}
                  current={at === 0}
                  large={at === 0 || isDrawn || drawn.has(slide.id)}
                  onDrawn={onDrawn}
                />
                {at === 0 && isFilm && filmFile !== null && box !== null && box.width > 0 ? (
                  <Film
                    key={slide.id}
                    ref={film}
                    file={filmFile}
                    original={original}
                    durationMs={slide.durationMs}
                    box={box}
                    quiet={quiet}
                  />
                ) : null}
                {at === 0 && isLive && box !== null ? (
                  <LiveClip
                    key={`${liveFile.version}/${liveFile.rendition}`}
                    file={liveFile}
                    box={box}
                    onEnd={() => setLive(null)}
                    onTrouble={() => {
                      setLive(null);
                      toasts.trouble("This clip can't play here");
                    }}
                  />
                ) : null}
              </div>
            ))
          )}
          {gone === null &&
          liveFile !== null &&
          box !== null &&
          box.width > 0 &&
          zoom.scale === 1 ? (
            <PlayLive
              playing={isLive}
              quiet={quiet}
              onPress={() => setLive(isLive ? null : photo)}
            />
          ) : null}
          <Turns order={order} has={has} quiet={quiet} onTurn={turnTo} />
        </div>
        <ViewerBar
          view={view}
          tile={gone === null ? tile : null}
          detail={detail}
          original={original}
          clip={clipOriginal}
          quiet={quiet}
          informed={informed}
          onInform={() => setInformed((last) => !last)}
          onClose={onClose}
          leave={leave}
        />
      </div>
      {informed ? (
        <aside
          aria-label="Details"
          className="relative shrink-0 overflow-y-auto border-hairline bg-dark-surface px-6 pt-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] max-sm:max-h-[55%] max-sm:border-t sm:w-90 sm:border-l"
        >
          <IconAction
            name="Close details"
            icon={XIcon}
            onPress={() => setInformed(false)}
            className="absolute top-3 right-3"
          />
          {detail === null ? null : (
            <div className="pr-8">
              <Details detail={detail} />
            </div>
          )}
        </aside>
      ) : null}
    </div>
  );
}

/**
 * The open photo over its screen: one at a time on black, with the photos beside it a swipe, an
 * arrow, or a click away. It covers the screen and is part of it, so the screen's photos stay as
 * they are for when it closes.
 */
export function Viewer({ view, photo, listed, onShow, onClose }: ViewerProps) {
  const dim = useRef<HTMLDivElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const presses = usePresses(popup);
  const open = photo !== undefined;
  // The photo stays drawn while the viewer fades out, and one opened meanwhile starts anew.
  const [last, setLast] = useState({ photo, open, visit: 0 });

  if (open !== last.open || (open && photo !== last.photo)) {
    setLast({
      photo: photo ?? last.photo,
      open,
      visit: open && !last.open ? last.visit + 1 : last.visit,
    });
  }

  const closed = useRef<typeof last | null>(null);

  /** Closes it once: it still hears presses until it is gone, and each would go further back. */
  const close = (): void => {
    if (!open || closed.current === last) return;

    closed.current = last;
    onClose();
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) close();
      }}
      // A click on a message over the viewer, such as Undo, is outside it and leaves it open.
      disablePointerDismissal
    >
      <DialogContent
        {...keepsShortcutsProps}
        ref={popup}
        initialFocus={popup}
        finalFocus={() =>
          document.querySelector<HTMLElement>(`[data-tile="${CSS.escape(last.photo ?? "")}"]`)
        }
        title="Open photo"
        headless
        backdrop={false}
        className="dark on-media inset-0 top-0 left-0 h-dvh max-h-none w-screen max-w-none translate-none overflow-visible rounded-none border-0 bg-transparent"
      >
        {/* Past the edges, so no line of the page shows where the screen ends between two pixels. */}
        <div ref={dim} aria-hidden className="absolute -inset-1 -z-10 bg-dark-bg" />
        {last.photo === undefined ? null : (
          <OpenPhoto
            key={last.visit}
            view={view}
            photo={last.photo}
            listed={listed}
            open={open}
            onShow={onShow}
            onClose={close}
            popup={popup}
            dim={dim}
            presses={presses}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
