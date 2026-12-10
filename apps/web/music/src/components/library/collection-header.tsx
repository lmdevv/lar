import type { Track, TrackFacts } from "@/lib/models";
import { Button } from "@/components/ui/button";
import { Skeleton, SkeletonLine } from "@/components/ui/skeleton";
import { Tooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { useRouter } from "@tanstack/react-router";
import { ChevronLeftIcon, PlayIcon, PlusIcon, ShuffleIcon } from "lucide-react";
import { useState } from "react";
import type { ReactNode } from "react";

import { CollectionMenu } from "@/components/playlists/collection-menu";
import { glassClassName } from "@/components/shell/phone-chrome";
import { useUi } from "@/components/shell/ui-state";
import { HOTKEYS } from "@/lib/hotkeys";
import type { LinkTarget } from "@/lib/use-copy-link";

import { useCollectionKeys } from "./collection-keys";
import { useListPlay } from "./list-player";

/**
 * The desktop title: two lines at most, each as tall as the font's ascent and descent, so the
 * clamp's clipping never cuts a descender or an accent and the last line clears the subtitle.
 */
const titleSize = "font-sans text-2xl leading-12.25 xl:text-display xl:leading-19.5";

const titleClassName = cn("line-clamp-2 font-heavy tracking-display text-text", titleSize);

const phonePillClassName =
  "flex h-12 grow basis-0 items-center justify-center gap-2 rounded-3xl bg-surface font-sans text-md/base font-semibold text-accent disabled:opacity-(--opacity-disabled)";

/** The header's own controls besides Play and Shuffle, which differ for a guest. */
export interface CollectionControls {
  /** On a desktop, after Shuffle: the menu, and buttons such as Share. */
  readonly actions?: ReactNode;
  /** The phone header's top bar, above the cover; none leaves the cover at the top. */
  readonly phoneBar?: ReactNode;
}

/**
 * The album-style header (album, playlist, liked songs): a large cover beside a mono
 * eyebrow, the display title, a subtitle, and Play / Shuffle with the controls it is given.
 * Phones center it iOS-style with Play and Shuffle pills. Play and Shuffle, and their keys, start
 * the songs on the screen's list player (`ListPlayerProvider`).
 */
export function CollectionHeader({
  cover,
  phoneCover,
  eyebrow,
  title,
  subtitle,
  phoneSubtitle,
  phoneMeta,
  badge,
  tracks,
  actions,
  phoneBar,
}: CollectionControls & {
  readonly cover: ReactNode;
  readonly phoneCover: ReactNode;
  readonly eyebrow: string;
  readonly title: string;
  readonly subtitle: ReactNode;
  readonly phoneSubtitle?: ReactNode;
  readonly phoneMeta?: string;
  /** A note after the controls, such as who a playlist is shared with. */
  readonly badge?: ReactNode;
  readonly tracks: ReadonlyArray<Pick<TrackFacts, "id">>;
}) {
  const play = useListPlay();
  const [pending, setPending] = useState<"play" | "shuffle" | null>(null);
  const empty = tracks.length === 0;

  const start = async (shuffle: boolean) => {
    setPending(shuffle ? "shuffle" : "play");
    await play(tracks, { shuffle });
    setPending(null);
  };

  useCollectionKeys(empty || pending !== null ? null : (shuffle) => void start(shuffle));

  const playShortcut = HOTKEYS["collection.play"].defaultHotkey;
  const shuffleShortcut = HOTKEYS["collection.shuffle"].defaultHotkey;

  return (
    <>
      <header className="hidden items-end gap-8 lg:flex">
        {cover}
        <div className="flex min-w-0 grow flex-col gap-4">
          <div className="flex flex-col gap-1">
            <span className="font-mono text-xs/xs tracking-mono text-text-muted uppercase">
              {eyebrow}
            </span>
            <h1 className={titleClassName}>{title}</h1>
            <div className="font-sans text-lg/lg font-medium text-text">{subtitle}</div>
          </div>
          <div className="flex items-center gap-3">
            <Tooltip label="Play" shortcut={playShortcut}>
              <Button
                variant="primary"
                disabled={empty}
                pending={pending === "play"}
                onClick={() => void start(false)}
              >
                <PlayIcon fill="currentColor" strokeWidth={0} />
                Play
              </Button>
            </Tooltip>
            <Tooltip label="Shuffle" shortcut={shuffleShortcut}>
              <Button
                variant="secondary"
                disabled={empty}
                pending={pending === "shuffle"}
                onClick={() => void start(true)}
              >
                <ShuffleIcon />
                Shuffle
              </Button>
            </Tooltip>
            {actions}
            {badge}
          </div>
        </div>
      </header>

      <header className="flex flex-col items-center pt-1 lg:hidden">
        {phoneBar === undefined ? null : (
          <div className="flex justify-between self-stretch">{phoneBar}</div>
        )}
        <div className={phoneBar === undefined ? undefined : "mt-3.5"}>{phoneCover}</div>
        <div className="flex flex-col items-center gap-0.5 px-6 pt-5 text-center">
          <h1 className="font-sans text-phone-title leading-lg font-bold tracking-snug text-text">
            {title}
          </h1>
          <div className="font-sans text-phone-title leading-lg text-accent">
            {phoneSubtitle ?? subtitle}
          </div>
          {phoneMeta === undefined ? null : (
            <span className="pt-1 font-sans text-xs/xs font-medium text-text-muted">
              {phoneMeta}
            </span>
          )}
        </div>
        <div className="flex gap-3.5 self-stretch pt-4.5">
          <Tooltip label="Play" shortcut={playShortcut}>
            <button
              type="button"
              disabled={empty}
              onClick={() => void start(false)}
              className={phonePillClassName}
            >
              <PlayIcon className="size-4" fill="currentColor" strokeWidth={0} />
              Play
            </button>
          </Tooltip>
          <Tooltip label="Shuffle" shortcut={shuffleShortcut}>
            <button
              type="button"
              disabled={empty}
              onClick={() => void start(true)}
              className={phonePillClassName}
            >
              <ShuffleIcon className="size-4.5" strokeWidth={2.2} />
              Shuffle
            </button>
          </Tooltip>
        </div>
      </header>
    </>
  );
}

/**
 * A household member's header controls: the collection's menu (Copy link, add to a playlist or the
 * queue, and `extra`) and `share` on a desktop; Back, Add to a new playlist, and the menu on a
 * phone.
 */
export const householdControls = ({
  tracks,
  label,
  link,
  extra,
  share,
}: {
  readonly tracks: ReadonlyArray<Track>;
  readonly label: string;
  /** What the menu's "Copy link" links to. */
  readonly link?: LinkTarget | undefined;
  readonly extra?: ReactNode;
  /** A button after the menu, such as Share. */
  readonly share?: ReactNode;
}): CollectionControls => ({
  actions: (
    <>
      <CollectionMenu tracks={tracks} label={label} link={link} extra={extra} />
      {share}
    </>
  ),
  phoneBar: (
    <>
      <BackButton />
      <div className="flex gap-2.5">
        <NewPlaylistButton tracks={tracks} />
        <CollectionMenu
          tracks={tracks}
          label={label}
          link={link}
          extra={extra}
          className={cn("size-11 border-hairline", glassClassName)}
        />
      </div>
    </>
  ),
});

const phoneGlassButton = cn(
  "flex size-11 items-center justify-center rounded-full text-text",
  glassClassName,
);

function BackButton() {
  const router = useRouter();

  return (
    <button
      type="button"
      aria-label="Back"
      onClick={() => router.history.back()}
      className={phoneGlassButton}
    >
      <ChevronLeftIcon className="size-5.5" strokeWidth={2.2} />
    </button>
  );
}

function NewPlaylistButton({ tracks }: { readonly tracks: ReadonlyArray<Track> }) {
  const { openNewPlaylist } = useUi();

  return (
    <button
      type="button"
      aria-label="Add to a new playlist"
      disabled={tracks.length === 0}
      onClick={() => openNewPlaylist(tracks.map((track) => track.id))}
      className={phoneGlassButton}
    >
      <PlusIcon className="size-5" strokeWidth={2} />
    </button>
  );
}

/**
 * `CollectionHeader`'s shape while its collection loads, at desktop and phone width, so nothing
 * moves when the header replaces it. It holds the phone meta line, which albums and playlists show.
 */
export function CollectionHeaderSkeleton({
  cover = "size-58 rounded-md",
  phoneCover = "size-67.5 rounded-lg",
}: {
  /** The desktop cover's size and corners, as the page draws it. */
  readonly cover?: string;
  /** The phone cover's size and corners, as the page draws it. */
  readonly phoneCover?: string;
}) {
  return (
    <>
      <div aria-hidden className="hidden items-end gap-8 lg:flex">
        <Skeleton className={cn("shrink-0", cover)} />
        <div className="flex min-w-0 grow flex-col gap-4">
          <div className="flex flex-col gap-1">
            <SkeletonLine className="font-mono text-xs/xs" bar="h-3 w-48" />
            <SkeletonLine className={titleSize} bar="h-8 w-96 max-w-full xl:h-12" />
            <SkeletonLine className="font-sans text-lg/lg" bar="h-4 w-40" />
          </div>
          <div className="flex items-center gap-3">
            <Skeleton className="h-row w-24 rounded-full" />
            <Skeleton className="h-row w-28 rounded-full" />
          </div>
        </div>
      </div>

      <div aria-hidden className="flex flex-col items-center pt-1 lg:hidden">
        <div className="h-11 self-stretch" />
        <Skeleton className={cn("mt-3.5", phoneCover)} />
        <div className="flex flex-col items-center gap-0.5 px-6 pt-5">
          <SkeletonLine className="font-sans text-phone-title leading-lg" bar="h-5 w-48" />
          <SkeletonLine className="font-sans text-phone-title leading-lg" bar="h-5 w-32" />
          <SkeletonLine className="pt-1 font-sans text-xs/xs" bar="h-2.5 w-36" />
        </div>
        <div className="flex gap-3.5 self-stretch pt-4.5">
          <Skeleton className="h-12 grow basis-0 rounded-3xl" />
          <Skeleton className="h-12 grow basis-0 rounded-3xl" />
        </div>
      </div>
    </>
  );
}
