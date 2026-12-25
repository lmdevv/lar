import type { Track, TrackFacts } from "@/lib/models";
import { Button } from "@/components/ui/button";
import { Skeleton, SkeletonLine } from "@/components/ui/skeleton";
import { Tooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { PlayIcon, ShuffleIcon } from "lucide-react";
import { useState } from "react";
import type { ReactNode } from "react";

import { CollectionMenu } from "@/components/playlists/collection-menu";
import { HOTKEYS } from "@/lib/hotkeys";
import type { LinkTarget } from "@/lib/use-copy-link";

import { useCollectionKeys } from "./collection-keys";
import { useListPlay } from "./list-player";

/**
 * The collection title: two lines at most, each as tall as the font's ascent and descent, so the
 * clamp's clipping never cuts a descender or an accent and the last line clears the subtitle.
 */
const titleSize =
  "font-sans text-xl leading-9 md:text-2xl md:leading-12.25 xl:text-display xl:leading-19.5";

const titleClassName = cn("line-clamp-2 font-heavy tracking-display text-text", titleSize);

export interface CollectionControls {
  readonly actions?: ReactNode;
}

export function CollectionHeader({
  cover,
  eyebrow,
  title,
  subtitle,
  badge,
  tracks,
  actions,
}: CollectionControls & {
  readonly cover: ReactNode;
  readonly eyebrow: ReactNode;
  readonly title: string;
  readonly subtitle: ReactNode;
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
    <header className="flex flex-col items-start gap-6 sm:flex-row sm:items-end md:gap-8">
      {cover}
      <div className="flex min-w-0 grow flex-col gap-4">
        <div className="flex flex-col gap-1">
          <span className="font-mono text-xs/xs tracking-mono text-text-muted uppercase">
            {eyebrow}
          </span>
          <h1 className={titleClassName}>{title}</h1>
          <div className="font-sans text-md/base font-medium text-text md:text-lg/lg">
            {subtitle}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-3">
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
  );
}

export const householdControls = ({
  tracks,
  label,
  link,
  extra,
  share,
}: {
  readonly tracks: ReadonlyArray<Track>;
  readonly label: string;
  readonly link?: LinkTarget | undefined;
  readonly extra?: ReactNode;
  readonly share?: ReactNode;
}): CollectionControls => ({
  actions: (
    <>
      <CollectionMenu tracks={tracks} label={label} link={link} extra={extra} />
      {share}
    </>
  ),
});

export function CollectionHeaderSkeleton({
  cover = "size-40 rounded-md sm:size-44 md:size-52 lg:size-58",
}: {
  readonly cover?: string;
}) {
  return (
    <div aria-hidden className="flex flex-col items-start gap-6 sm:flex-row sm:items-end md:gap-8">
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
  );
}
