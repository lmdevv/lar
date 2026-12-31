import { monthTitle, shortMonth } from "@lar-media/photos-core/dates";
import { blockIndexAt, endOf } from "@lar-media/photos-core/places";
import type { Place } from "@lar-media/photos-core/places";
import { alongTrack, placeAlong, trackOf, yearMarks } from "@lar-media/photos-core/track";
import { cn } from "@lar-media/ui/lib/utils";
import { ChevronsUpDownIcon } from "lucide-react";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { KeyboardEvent, PointerEvent } from "react";

import type { TimelineLayout } from "./layout";
import { SAME_PLACE } from "./view";

/** How long the thumb stays after a scroll on a touch screen, and the month beside it anywhere. */
const LINGER_MS = 1200;

/** The thumb's height. The track is this much shorter than its strip, so the thumb stays on it. */
const THUMB = 48;

/** How far short of the page's end still counts as its end: browsers round the last scroll. */
const AT_END = 1;

/** The least room between two years. */
const YEAR_ROOM = 28;

const MONTHS_A_PAGE = 12;

const KEY_STEPS = new Map([
  ["ArrowUp", -1],
  ["ArrowLeft", -1],
  ["ArrowDown", 1],
  ["ArrowRight", 1],
  ["PageUp", -MONTHS_A_PAGE],
  ["PageDown", MONTHS_A_PAGE],
  ["Home", Number.NEGATIVE_INFINITY],
  ["End", Number.POSITIVE_INFINITY],
]);

/**
 * The strip down the right edge that stands for the whole timeline: drag it to any month, or step
 * through the months with the arrow keys. It takes the place of the page's scrollbar.
 *
 * @param top - Where the timeline last put the page.
 * @param readTop - Where the page shows the timeline from now.
 * @param onDrag - Told when a drag starts and ends.
 */
export function DateScrubber({
  layout,
  height,
  top: putAt,
  lastTop,
  insetTop,
  readTop,
  onJump,
  onDrag,
}: {
  readonly layout: TimelineLayout;
  readonly height: number;
  readonly top: number;
  readonly lastTop: number;
  readonly insetTop: number;
  readonly readTop: () => number;
  readonly onJump: (place: Place) => void;
  readonly onDrag: (dragging: boolean) => void;
}) {
  const strip = useRef<HTMLDivElement>(null);
  const thumb = useRef<HTMLDivElement>(null);
  const grabbed = useRef(0);
  /**
   * The month last jumped to, or one past them all for the end, until the person scrolls. The page
   * can't put a short month near the end at its top, so where the page is does not tell.
   */
  const aimed = useRef<string | null>(null);
  const [month, setMonth] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [moving, setMoving] = useState(false);
  const track = useMemo(() => trackOf(layout, lastTop), [layout, lastTop]);
  const room = Math.max(1, height - THUMB);
  const years = useMemo(() => yearMarks(track, YEAR_ROOM / room), [track, room]);
  const shown = layout.blocks[Math.min(month, layout.blocks.length - 1)];

  const last = layout.blocks.length - 1;
  const end = endOf(layout.order);

  /** The index of the month last jumped to; null when there is none. */
  const aimedAt = (): number | null => {
    if (aimed.current === end.month) return last;

    const at = layout.blocks.findIndex((block) => block.month === aimed.current);

    return at === -1 ? null : at;
  };

  const follow = useEffectEvent(() => {
    const top = readTop();

    if (thumb.current !== null) {
      thumb.current.style.transform = `translateY(${alongTrack(track, top) * room}px)`;
    }

    const target = aimedAt();

    if (target !== null) setMonth(target);
    else setMonth(top >= lastTop - AT_END ? last : blockIndexAt(layout, Math.max(0, top)));
  });

  const jump = (place: Place): void => {
    aimed.current = place.month;
    setMonth((now) => aimedAt() ?? now);
    onJump(place);
  };

  const letGo = useEffectEvent(() => {
    if (Math.abs(readTop() - putAt) > SAME_PLACE) aimed.current = null;
  });

  useLayoutEffect(() => follow(), [track, room, lastTop]);

  useEffect(() => {
    let timer = 0;

    const onScroll = () => {
      letGo();
      follow();
      setMoving(true);
      window.clearTimeout(timer);
      timer = window.setTimeout(() => setMoving(false), LINGER_MS);
    };

    window.addEventListener("scroll", onScroll, { passive: true });

    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("scroll", onScroll);
    };
  }, []);

  // The slider also leaves the page in the middle of a drag, when all the photos fit in it.
  const whileThere = useCallback(
    () => () => {
      setDragging(false);
      onDrag(false);
    },
    [onDrag],
  );

  if (shown === undefined || lastTop === 0) return null;

  const jumpTo = (clientY: number): void => {
    const top = strip.current?.getBoundingClientRect().top ?? 0;
    const place = placeAlong(track, (clientY - top - grabbed.current) / room);

    if (place !== null) jump(place);
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return;

    const box = thumb.current?.getBoundingClientRect();
    const onThumb = box !== undefined && event.clientY >= box.top && event.clientY <= box.bottom;

    grabbed.current = onThumb ? event.clientY - box.top : THUMB / 2;
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragging(true);
    onDrag(true);

    if (!onThumb) jumpTo(event.clientY);
  };

  const onPointerEnd = (): void => {
    if (!dragging) return;

    setDragging(false);
    onDrag(false);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const step = KEY_STEPS.get(event.key);

    if (step === undefined || event.ctrlKey || event.metaKey || event.altKey) return;

    // Keys come faster than the page draws, so each starts from the month the one before went to.
    const from = aimedAt() ?? month;
    const block = layout.blocks[Math.min(last, Math.max(0, from + step))];
    const toEnd = event.key === "End" || (step > 0 && from === last);

    event.preventDefault();

    if (block !== undefined) jump(toEnd ? end : { month: block.month, share: 0 });
  };

  return (
    <div
      ref={strip}
      data-slot="date-scrubber"
      data-dragging={dragging || undefined}
      data-moving={moving || undefined}
      className="group/scrubber pointer-events-none fixed right-0 z-20 w-16 select-none"
      style={{ top: insetTop, height }}
    >
      <div
        aria-hidden
        className="absolute inset-0 bg-page/85 opacity-0 transition-opacity group-hover/scrubber:opacity-100 group-data-dragging/scrubber:opacity-100"
      >
        {years.map(({ year, along }) => (
          <span
            key={year}
            className="absolute right-4 text-caption/caption font-medium text-text-muted tabular-nums"
            style={{ top: along * room + THUMB / 2 - 8 }}
          >
            {year}
          </span>
        ))}
      </div>
      <div
        ref={whileThere}
        role="slider"
        tabIndex={0}
        aria-label="Date"
        aria-orientation="vertical"
        aria-valuemin={0}
        aria-valuemax={layout.blocks.length - 1}
        aria-valuenow={month}
        aria-valuetext={monthTitle(shown.month)}
        onPointerDown={onPointerDown}
        onPointerMove={(event) => {
          if (event.buttons === 0) onPointerEnd();
          else if (dragging) jumpTo(event.clientY);
        }}
        onPointerUp={onPointerEnd}
        onPointerCancel={onPointerEnd}
        onLostPointerCapture={onPointerEnd}
        onKeyDown={onKeyDown}
        className="group/slider absolute inset-y-0 right-0 w-4 cursor-ns-resize touch-none outline-none group-hover/scrubber:w-16 focus-visible:ring-2 focus-visible:ring-accent pointer-coarse:pointer-events-none pointer-fine:pointer-events-auto"
      >
        <div ref={thumb} className="absolute top-0 right-0" style={{ height: THUMB }}>
          <span
            aria-hidden
            className={cn(
              "absolute inset-y-1 right-1 flex w-1.5 items-center justify-center text-bg rounded-pill bg-text/45 transition-opacity group-hover/scrubber:bg-text group-data-dragging/scrubber:bg-accent",
              "pointer-coarse:pointer-events-auto pointer-coarse:inset-y-0 pointer-coarse:-right-1 pointer-coarse:w-9 pointer-coarse:bg-text",
              !moving && !dragging && "pointer-coarse:pointer-events-none pointer-coarse:opacity-0",
            )}
          >
            <ChevronsUpDownIcon className="hidden size-5 pointer-coarse:block" strokeWidth={1.75} />
          </span>
          <span
            aria-hidden
            className={cn(
              "absolute top-1/2 right-10 -translate-y-1/2 rounded-pill bg-text px-3 py-1.5 text-label/label font-semibold whitespace-nowrap text-bg opacity-0 transition-opacity",
              "group-hover/scrubber:opacity-100 group-focus-visible/slider:opacity-100",
              (moving || dragging) && "opacity-100",
            )}
          >
            {shortMonth(shown.month)}
          </span>
        </div>
      </div>
    </div>
  );
}
