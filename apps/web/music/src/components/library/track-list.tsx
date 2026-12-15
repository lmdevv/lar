import { creditKey, creditsOf } from "@lar-media/contracts/artist-credits";
import type { CreditedItem } from "@lar-media/contracts/artist-credits";
import type { ArtistId, TrackId } from "@/lib/models";
import type { Track, TrackFacts } from "@/lib/models";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { Link } from "@tanstack/react-router";
import { MoreHorizontalIcon, PlayIcon } from "lucide-react";
import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ReactElement, ReactNode } from "react";

import { TrackMenu } from "@/components/playlists/track-menu";
import { formatDuration, formatQuality } from "@/lib/format";

import { ArtistCredits, creditText } from "./artist-credits";
import { Artwork, PlayingBars } from "./artwork";
import { LikeButton } from "./like-button";
import { useListPlay, usePlayingSong } from "./list-player";
import { dropLine } from "@/lib/reorder";
import type { DropSide } from "@/lib/reorder";
import { useIsDesktop } from "@/lib/use-media";
import { useWindowed } from "@/lib/use-windowed";

import { MoveButtons, ReorderHandle } from "./reorder";
import type { Reorder } from "./reorder";

/** Reordering for a list whose rows can move: drag (desktop) or up/down buttons (phone mode). */
export interface ListReorder {
  readonly reorder: Reorder;
  readonly mode: "drag" | "buttons";
}

/**
 * `album` is the numbered Apple-style list (album detail); `list` is the songs table with covers
 * and album and format columns (Songs, playlists, Liked songs, and Home's shelves without format).
 */
export type TrackListVariant = "album" | "list";

const headerCell = "text-left font-mono text-xs/xs font-normal tracking-mono text-text-muted";

const rowHeightClassName = (variant: TrackListVariant): string =>
  variant === "album" ? "h-12 lg:h-row" : "h-12 lg:h-13";

const rowClassName = (variant: TrackListVariant): string =>
  cn(
    "group/row relative flex shrink-0 items-center rounded-sm select-none",
    rowHeightClassName(variant),
    "border-t-hairline border-border pr-1 lg:gap-3 lg:border-t-0 lg:px-2",
    variant === "album" ? undefined : "gap-3",
    "hover:bg-surface data-popup-open:bg-surface has-[[data-popup-open]]:bg-surface",
  );

/** The rows' reorder controls: the same object while the list's mode is, so rows stay memoized. */
interface RowReorder {
  readonly mode: ListReorder["mode"];
  readonly rowProps: Reorder["rowProps"];
  readonly moveBy: Reorder["moveBy"];
}

/** The playing song, and whether it plays, as a block's rows see it. */
interface NowPlaying {
  readonly trackId: string | null;
  readonly playing: boolean;
}

type RenderRow = (track: TrackFacts, index: number, now: NowPlaying) => ReactNode;

/** The menu a row asks for: one for a song that plays, or a shorter one for a song that can't. */
interface RowMenu {
  readonly playable: boolean;
  /** Whether the row stands in for a song you may not know anything about. */
  readonly withheld: boolean;
  /** The list's own entries for the row (`menuExtra`). */
  readonly extra: ReactNode;
}

interface RowMenus {
  readonly button: ReactNode;
  readonly around: (row: ReactElement) => ReactNode;
}

/**
 * What a row offers besides playing its song: a household member's like button and song menu. A
 * guest's rows offer neither.
 */
export interface RowActions<T> {
  /** The like button, in the desktop column before the time. */
  readonly like: (track: T) => ReactNode;
  /** The row's More button and its context menu. */
  readonly menu: (track: T, menu: RowMenu) => RowMenus;
}

/**
 * A list's row actions found by a row's place in the list, with the list's own menu entries
 * folded in, so rows take the same object for as long as the list's songs and actions stay put.
 */
interface PlacedActions {
  readonly like: (index: number) => ReactNode;
  readonly menu: (index: number, menu: Omit<RowMenu, "extra">) => RowMenus | undefined;
}

/** A household member's rows: like any song, and open its menu of playlist, queue, and go-to. */
export const householdRows: RowActions<Track> = {
  like: (track) => (
    <LikeButton
      track={track}
      className={cn(
        "size-9 opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100",
        track.liked && "opacity-100",
      )}
      iconClassName="size-4.5"
    />
  ),
  menu: (track, menu) => ({
    button: (
      <TrackMenu
        track={track}
        {...menu}
        className="lg:opacity-0 lg:group-hover/row:opacity-100 lg:focus-visible:opacity-100 lg:data-popup-open:opacity-100"
        trigger={<MoreHorizontalIcon className="size-5" />}
      />
    ),
    around: (row) => (
      <TrackMenu track={track} {...menu}>
        {row}
      </TrackMenu>
    ),
  }),
};

const ListLengthContext = createContext(0);

/**
 * Whether a song names artists its album doesn't: another artist string, or a credit the album
 * lacks, such as a featured artist the title names.
 */
const namesOthers = (track: TrackFacts, album: CreditedItem<ArtistId>): boolean => {
  if (creditKey(track.artist) !== creditKey(album.artist)) return true;

  const albumArtists = new Set(creditsOf(album).map((credit) => credit.artistId));

  return creditsOf(track).some((credit) => !albumArtists.has(credit.artistId));
};

const numberCell = "w-7.5 shrink-0 lg:w-7";

const coverClassName = "size-11 rounded-xs lg:size-row";

const formatCell = "hidden w-27.5 shrink-0 font-mono text-xs/xs text-text-muted lg:block";

const useRowPlay = (
  tracks: ReadonlyArray<TrackFacts>,
  unavailable: ((index: number) => string | null) | undefined,
) => {
  const play = useListPlay();

  return useCallback(
    (index: number) => {
      if (unavailable === undefined) {
        void play(tracks, { index });

        return;
      }

      const playable = tracks.filter((_, position) => unavailable(position) === null);

      const before = tracks.slice(0, index).filter((_, position) => unavailable(position) === null);

      void play(playable, { index: before.length });
    },
    [play, tracks, unavailable],
  );
};

/**
 * A list of songs with the track row states: default, hover (play glyph and actions), and playing
 * (accent bars and semibold title), with the row actions it is given. Rows play on the screen's
 * list player (`ListPlayerProvider`).
 */
export function TrackList<T extends TrackFacts>({
  tracks,
  rows,
  variant,
  format = true,
  rowActions,
  artistLinks = true,
  menuExtra,
  label,
  header = true,
  unavailable,
  withheld,
  byline,
  album,
  highlight,
  reorder,
  windowing = "long",
  rowKey,
}: {
  readonly tracks: ReadonlyArray<T>;
  /**
   * Shows only the first `rows` songs, as a shelf of a longer list does; a row still plays all of
   * `tracks` from its song. Without it every song has a row.
   */
  readonly rows?: number | undefined;
  readonly variant: TrackListVariant;
  /**
   * Whether a `list` row shows the song's file format in a column after its album. Home's shelves
   * leave it out.
   */
  readonly format?: boolean;
  /** Each row's like button and menu: `householdRows`, or none for a guest. */
  readonly rowActions?: RowActions<T> | undefined;
  /**
   * Whether artist names link to their pages, which only the household can open. A phone's row
   * is one play button, so its names are text either way.
   */
  readonly artistLinks?: boolean;
  /** The list's own entries for a row's menu. */
  readonly menuExtra?: (track: T, index: number) => ReactNode;
  readonly label: string;
  readonly header?: boolean;
  /**
   * Why the song at an index can't play ("Unavailable" when its file is gone, "No access" when it
   * is in a library you can't listen to), or null when it can. Such rows are greyed out, can't be
   * played, and keep their menu so they can be removed.
   */
  readonly unavailable?: (index: number) => string | null;
  /**
   * Whether the row at an index stands in for a song you may not know anything about: its menu
   * keeps only `menuExtra`.
   */
  readonly withheld?: (index: number) => boolean;
  /** More to say under a row's artist, such as who added it to a shared playlist. */
  readonly byline?: ((index: number) => string | null) | undefined;
  /**
   * The album, on an album's list: a row whose song names artists the album doesn't, such as a
   * compilation's song or one with a featured artist, shows the song's artists under its title.
   */
  readonly album?: CreditedItem<ArtistId> | undefined;
  /** A song to highlight and scroll to, from a shared song link. */
  readonly highlight?: TrackId | null;
  /** Lets rows be moved; the list's order then comes back from the server. */
  readonly reorder?: ListReorder | undefined;
  /**
   * `long` windows lists longer than one block of rows; `always` also windows a single block, for
   * callers that list one page of a longer list per `TrackList` (Songs).
   */
  readonly windowing?: "long" | "always";
  /**
   * A stable key for the row at an index, such as a playlist entry's ID, so moving or adding an
   * entry doesn't remount the rows around it. Without it rows are keyed by place and song.
   */
  readonly rowKey?: ((index: number) => string) | undefined;
}) {
  const play = useRowPlay(tracks, unavailable);
  const table = useRef<HTMLTableElement>(null);

  const highlightIndex =
    highlight === undefined || highlight === null
      ? -1
      : tracks.findIndex((track) => track.id === highlight);

  const mode = reorder?.mode;
  const rowProps = reorder?.reorder.rowProps;
  const moveBy = reorder?.reorder.moveBy;

  const controls = useMemo(
    (): RowReorder | undefined =>
      mode === undefined || rowProps === undefined || moveBy === undefined
        ? undefined
        : { mode, rowProps, moveBy },
    [mode, rowProps, moveBy],
  );

  const actions = useMemo(
    (): PlacedActions | undefined =>
      rowActions === undefined
        ? undefined
        : {
            like: (index) => {
              const track = tracks[index];

              return track === undefined ? null : rowActions.like(track);
            },
            menu: (index, menu) => {
              const track = tracks[index];

              return track === undefined
                ? undefined
                : rowActions.menu(track, { ...menu, extra: menuExtra?.(track, index) });
            },
          },
    [rowActions, menuExtra, tracks],
  );

  const dragging = reorder?.reorder.dragging ?? null;
  const [probe, setProbe] = useState<HTMLElement | null>(null);
  const rowHeight = useRowHeight(probe);
  const desktop = useIsDesktop();
  const scrolledTo = useRef<TrackId | null>(null);

  useEffect(() => {
    if (highlight === undefined || highlight === null || highlightIndex === -1) return undefined;

    if (rowHeight === null || scrolledTo.current === highlight) return undefined;

    const frame = requestAnimationFrame(() => {
      const block =
        table.current?.querySelectorAll(":scope > tbody")[Math.floor(highlightIndex / BLOCK_ROWS)];

      const row = block?.children[highlightIndex % BLOCK_ROWS];

      if (row === undefined) return;
      row.scrollIntoView({ block: "center" });
      scrolledTo.current = highlight;
    });

    return () => cancelAnimationFrame(frame);
  }, [highlight, highlightIndex, rowHeight]);

  const renderRow = (track: TrackFacts, index: number, now: NowPlaying) => (
    <TrackRow
      key={rowKey?.(index) ?? `${index}-${track.id}`}
      track={track}
      index={index}
      variant={variant}
      format={format}
      current={track.id === now.trackId}
      playing={track.id === now.trackId && now.playing}
      unavailable={unavailable?.(index) ?? null}
      withheld={withheld?.(index) ?? false}
      byline={byline?.(index) ?? null}
      artists={variant === "list" || (album !== undefined && namesOthers(track, album))}
      artistLinks={artistLinks && desktop}
      highlighted={highlight === track.id}
      reorder={controls}
      dropSide={reorder?.mode === "drag" ? reorder.reorder.dropSide(index) : null}
      onPlay={play}
      actions={actions}
    />
  );

  return (
    <div className="relative">
      {/* Remounts at the desktop breakpoint, so the row height is read again before paint: the
          probe's resize observer reports a frame later. */}
      <div
        key={desktop ? "desktop" : "phone"}
        ref={setProbe}
        aria-hidden
        className={cn(rowHeightClassName(variant), "pointer-events-none invisible absolute")}
      />
      <table ref={table} aria-label={label} className="flex flex-col">
        <thead>
          <tr
            className={cn(
              "hidden h-8 shrink-0 items-center gap-3 border-b border-border px-2",
              header && "lg:flex",
            )}
          >
            {variant === "album" ? (
              <>
                <th scope="col" className={cn(headerCell, "w-7 shrink-0 text-right")}>
                  #
                </th>
                <th scope="col" className={cn(headerCell, "grow")}>
                  TITLE
                </th>
              </>
            ) : (
              <>
                <td aria-hidden className="w-row shrink-0" />
                <th scope="col" className={cn(headerCell, "grow-2 basis-0")}>
                  TITLE
                </th>
                <th scope="col" className={cn(headerCell, "grow-[1.4] basis-0")}>
                  ALBUM
                </th>
                {format ? (
                  <th scope="col" className={cn(headerCell, "w-27.5 shrink-0")}>
                    FORMAT
                  </th>
                ) : null}
              </>
            )}
            <td aria-hidden className="w-9 shrink-0" />
            <th scope="col" className={cn(headerCell, "w-row-touch shrink-0 text-right")}>
              TIME
            </th>
            <td aria-hidden className="w-9 shrink-0" />
          </tr>
        </thead>
        <ListLengthContext value={tracks.length}>
          <WindowedRows
            tracks={rows === undefined ? tracks : tracks.slice(0, rows)}
            renderRow={renderRow}
            pinned={[highlightIndex, dragging ?? -1]}
            pinOneBlock={windowing === "long"}
            rowHeight={rowHeight}
          />
        </ListLengthContext>
      </table>
    </div>
  );
}

const BLOCK_ROWS = 100;

function WindowedRows({
  tracks,
  renderRow,
  pinned,
  pinOneBlock,
  rowHeight,
}: {
  readonly tracks: ReadonlyArray<TrackFacts>;
  readonly renderRow: RenderRow;
  readonly pinned: ReadonlyArray<number>;
  readonly pinOneBlock: boolean;
  readonly rowHeight: number | null;
}) {
  const starts = Array.from(
    { length: Math.ceil(tracks.length / BLOCK_ROWS) },
    (_, block) => block * BLOCK_ROWS,
  );

  return starts.map((start) => (
    <RowBlock
      key={start}
      tracks={tracks}
      start={start}
      renderRow={renderRow}
      first={start === 0}
      pinned={
        (pinOneBlock && tracks.length <= BLOCK_ROWS) ||
        pinned.some((index) => index >= start && index < start + BLOCK_ROWS)
      }
      rowHeight={rowHeight}
    />
  ));
}

const useRowHeight = (probe: HTMLElement | null): number | null => {
  const [height, setHeight] = useState<number | null>(null);

  useLayoutEffect(() => {
    if (probe === null) return undefined;

    const read = (size: number) => {
      if (size > 0) setHeight(size);
    };

    read(probe.getBoundingClientRect().height);

    const observer = new ResizeObserver((entries) => {
      const size = entries.at(-1)?.borderBoxSize[0]?.blockSize;

      if (size !== undefined) read(size);
    });

    observer.observe(probe);

    return () => observer.disconnect();
  }, [probe]);

  return height;
};

function RowBlock({
  tracks,
  start,
  renderRow,
  first,
  pinned,
  rowHeight,
}: {
  readonly tracks: ReadonlyArray<TrackFacts>;
  readonly start: number;
  readonly renderRow: RenderRow;
  readonly first: boolean;
  readonly pinned: boolean;
  readonly rowHeight: number | null;
}) {
  const count = Math.min(BLOCK_ROWS, tracks.length - start);

  const { ref, shown, height } = useWindowed({
    initiallyNear: first,
    pinned,
    estimate: rowHeight === null ? null : rowHeight * count,
    size: count,
  });

  return (
    <tbody ref={ref} style={shown ? undefined : { height: height ?? 0 }}>
      {shown ? (
        <ShownRows tracks={tracks} start={start} count={count} renderRow={renderRow} />
      ) : null}
    </tbody>
  );
}

function ShownRows({
  tracks,
  start,
  count,
  renderRow,
}: {
  readonly tracks: ReadonlyArray<TrackFacts>;
  readonly start: number;
  readonly count: number;
  readonly renderRow: RenderRow;
}) {
  const { trackId, status } = usePlayingSong();
  const now = { trackId, playing: status === "playing" || status === "buffering" };

  return tracks
    .slice(start, start + count)
    .map((track, offset) => renderRow(track, start + offset, now));
}

function RowMover({
  reorder,
  label,
  index,
  place,
}: {
  readonly reorder: RowReorder | undefined;
  readonly label: string;
  readonly index: number;
  readonly place: "start" | "end";
}) {
  const count = useContext(ListLengthContext);

  if (reorder === undefined) return null;

  if (reorder.mode === "drag" && place === "start") {
    return (
      <td className="relative hidden shrink-0 lg:flex">
        <ReorderHandle
          label={label}
          index={index}
          count={count}
          reorder={reorder}
          className="-mx-1 opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100"
        />
      </td>
    );
  }

  if (reorder.mode === "buttons" && place === "end") {
    return (
      <td className="relative flex shrink-0">
        <MoveButtons label={label} index={index} count={count} reorder={reorder} />
      </td>
    );
  }

  return null;
}

const movable = (reorder: RowReorder | undefined, index: number, dropSide: DropSide | null) =>
  reorder?.mode === "drag"
    ? { props: reorder.rowProps(index), line: dropLine(dropSide) }
    : { props: {}, line: null };

const TrackRow = memo(function TrackRow({
  track,
  index,
  variant,
  format,
  current,
  playing,
  unavailable,
  withheld,
  byline,
  artists,
  artistLinks,
  highlighted,
  reorder,
  dropSide,
  onPlay,
  actions,
}: {
  readonly track: TrackFacts;
  readonly index: number;
  readonly variant: TrackListVariant;
  /** Whether a `list` row shows the song's file format. */
  readonly format: boolean;
  readonly current: boolean;
  readonly playing: boolean;
  readonly unavailable: string | null;
  readonly withheld: boolean;
  readonly byline: string | null;
  /** Whether the row names the song's artists under its title. */
  readonly artists: boolean;
  /**
   * Whether each name links to its artist: on a desktop. On a phone the whole row is one play
   * button, so the names are text and the row's menu opens each artist.
   */
  readonly artistLinks: boolean;
  readonly highlighted: boolean;
  readonly reorder: RowReorder | undefined;
  readonly dropSide: DropSide | null;
  readonly onPlay: (index: number) => void;
  readonly actions: PlacedActions | undefined;
}) {
  const number = track.trackNumber ?? index + 1;
  const playRow = () => onPlay(index);
  const move = movable(reorder, index, dropSide);

  const menus = actions?.menu(index, { playable: unavailable === null, withheld });

  if (unavailable !== null) {
    return (
      <UnavailableRow
        track={track}
        number={number}
        variant={variant}
        format={format}
        reason={unavailable}
        byline={byline}
        menus={menus}
        mover={{ reorder, index, dropSide }}
      />
    );
  }

  const playButton = (
    <button
      type="button"
      aria-label={`Play ${track.title}`}
      onClick={(event) => {
        event.stopPropagation();
        playRow();
      }}
      className="absolute inset-0 flex items-center justify-center rounded-xs outline-none pointer-events-none opacity-0 group-hover/row:pointer-events-auto group-hover/row:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring/50"
    >
      <PlayIcon className="size-3.5 text-text" fill="currentColor" strokeWidth={0} />
    </button>
  );

  const row = (
    <tr
      aria-current={current ? "true" : undefined}
      data-highlighted={highlighted ? "" : undefined}
      onDoubleClick={playRow}
      {...move.props}
      className={cn(
        rowClassName(variant),
        highlighted && "bg-surface ring-2 ring-accent/40",
        move.line,
      )}
    >
      <RowMover reorder={reorder} label={track.title} index={index} place="start" />
      {variant === "album" ? (
        <td className={cn(numberCell, "relative flex h-full items-center lg:justify-end")}>
          {playing ? (
            <PlayingBars />
          ) : (
            <span
              className={cn(
                "font-sans text-md/base text-text-muted lg:font-mono lg:text-sm/xs lg:group-hover/row:invisible lg:group-has-[:focus-visible]/row:invisible",
                current && "text-accent lg:text-text-muted",
              )}
            >
              {number}
            </span>
          )}
          {playing ? null : <span className="hidden lg:contents">{playButton}</span>}
        </td>
      ) : (
        <td className="relative shrink-0">
          <Artwork url={track.artUrl} seed={track.albumId} className={coverClassName}>
            {playing ? (
              <span className="absolute inset-0 flex items-end justify-center bg-dark-canvas/35 pb-2.5">
                <PlayingBars />
              </span>
            ) : (
              <span className="hidden lg:contents">{playButton}</span>
            )}
          </Artwork>
        </td>
      )}

      <td
        className={cn(
          "flex min-w-0 flex-col gap-px",
          variant === "album" ? "grow" : "grow lg:grow-2 lg:basis-0",
        )}
      >
        <button
          type="button"
          aria-label={`Play ${track.title}`}
          onClick={playRow}
          className="absolute inset-0 lg:hidden"
        />
        <span
          className={cn(
            "truncate font-sans text-text",
            variant === "album" ? "text-md/base lg:text-base/sm" : "text-md/base lg:text-base/sm",
            current && "font-semibold max-lg:text-accent max-lg:font-medium",
          )}
        >
          {track.title}
        </span>
        {artists ? (
          <span className="truncate font-sans text-sm/xs text-text-muted">
            <ArtistCredits item={track} links={artistLinks} />
            {byline === null ? null : ` · ${byline}`}
          </span>
        ) : null}
      </td>

      {variant === "list" ? (
        <>
          <td className="hidden min-w-0 grow-[1.4] basis-0 lg:block">
            <Link
              to="/albums/$albumId"
              params={{ albumId: track.albumId }}
              className="relative truncate font-sans text-sm/xs text-text-muted hover:text-text hover:underline"
            >
              {track.album}
            </Link>
          </td>
          {format ? <td className={formatCell}>{formatQuality(track)}</td> : null}
        </>
      ) : null}

      <td className="relative hidden w-9 shrink-0 justify-center lg:flex">
        {actions?.like(index)}
      </td>
      <td className="hidden w-row-touch shrink-0 text-right font-mono text-sm/xs text-text-muted lg:block">
        {formatDuration(track.durationMs)}
      </td>
      <RowMover reorder={reorder} label={track.title} index={index} place="end" />
      <td className="relative flex w-12 shrink-0 justify-center lg:w-9">{menus?.button}</td>
    </tr>
  );

  return menus === undefined ? row : menus.around(row);
});

function UnavailableRow({
  track,
  number,
  variant,
  format,
  reason,
  byline,
  menus,
  mover,
}: {
  readonly track: TrackFacts;
  readonly number: number;
  readonly variant: TrackListVariant;
  readonly format: boolean;
  readonly reason: string;
  readonly byline: string | null;
  /** The row's menu for a song that can't play. */
  readonly menus: RowMenus | undefined;
  readonly mover: {
    readonly reorder: RowReorder | undefined;
    readonly index: number;
    readonly dropSide: DropSide | null;
  };
}) {
  const move = movable(mover.reorder, mover.index, mover.dropSide);

  const row = (
    <tr {...move.props} className={cn(rowClassName(variant), "gap-3", move.line)}>
      <RowMover reorder={mover.reorder} index={mover.index} label={track.title} place="start" />
      <td className="flex min-w-0 grow items-center gap-3 opacity-(--opacity-muted)">
        {variant === "album" ? (
          <span
            aria-hidden
            className={cn(
              numberCell,
              "font-sans text-md/base text-text-muted lg:text-right lg:font-mono lg:text-sm/xs",
            )}
          >
            {number}
          </span>
        ) : (
          <Artwork
            url={track.artUrl}
            seed={track.albumId}
            className={cn(coverClassName, "shrink-0 grayscale")}
          />
        )}
        <span className="flex min-w-0 grow flex-col gap-px lg:grow-2 lg:basis-0">
          <span className="truncate font-sans text-md/base text-text lg:text-base/sm">
            {track.title}
          </span>
          <span className="truncate font-sans text-sm/xs text-text-muted">
            {[reason, creditText(track), byline].filter((part) => part !== null).join(" · ")}
          </span>
        </span>
        {variant === "list" ? (
          <>
            <span className="hidden min-w-0 grow-[1.4] basis-0 truncate font-sans text-sm/xs text-text-muted lg:block">
              {track.album}
            </span>
            {format ? <span className={formatCell}>{formatQuality(track)}</span> : null}
          </>
        ) : null}
        <span aria-hidden className="hidden w-9 shrink-0 lg:block" />
        <span className="hidden w-row-touch shrink-0 text-right font-mono text-sm/xs text-text-muted lg:block">
          {formatDuration(track.durationMs)}
        </span>
      </td>
      <RowMover reorder={mover.reorder} index={mover.index} label={track.title} place="end" />
      <td className="relative flex w-12 shrink-0 justify-center lg:w-9">{menus?.button}</td>
    </tr>
  );

  return menus === undefined ? row : menus.around(row);
}

/**
 * Skeleton rows matching the track list of `variant` while songs load, at the list's row height,
 * so the songs replace them without moving.
 */
export function TrackListSkeleton({
  rows = 8,
  variant = "list",
  header = false,
}: {
  readonly rows?: number;
  readonly variant?: TrackListVariant;
  /** Draws the list's desktop column header first, for a skeleton that stands for a whole list. */
  readonly header?: boolean;
}) {
  return (
    <div aria-hidden className="flex flex-col">
      {header ? <div className="hidden h-8 shrink-0 border-b border-border lg:block" /> : null}
      {Array.from({ length: rows }, (_, index) => (
        <div
          key={index}
          className={cn("flex items-center gap-3 px-2", rowHeightClassName(variant))}
        >
          <span className="flex w-7 shrink-0 justify-end">
            <Skeleton className="h-2.5 w-3" />
          </span>
          <span className={variant === "album" ? "grow" : "grow-2 basis-0"}>
            <Skeleton className="h-2.5 w-45 max-w-full" />
          </span>
          <span className={cn("hidden grow-[1.4] basis-0", variant === "list" && "lg:block")}>
            <Skeleton className="h-2.5 w-27.5" />
          </span>
          <span className="flex w-row-touch shrink-0 justify-end">
            <Skeleton className="h-2.5 w-8" />
          </span>
          <span className="w-9 shrink-0" />
        </div>
      ))}
    </div>
  );
}
