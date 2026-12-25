import { SkeletonLine } from "@/components/ui/skeleton";
import { createFileRoute } from "@tanstack/react-router";
import { HeartIcon } from "lucide-react";
import type { ReactNode } from "react";

import { CollectionHeader, householdControls } from "@/components/library/collection-header";
import { MoreFailed } from "@/components/library/paged";
import { TrackList, TrackListSkeleton, householdRows } from "@/components/library/track-list";
import { formatCount, formatTotal, plural } from "@/lib/format";
import type { Track } from "@/lib/models";
import { preloadLikedSongs, useLikedSongs } from "@/lib/use-liked-songs";

export const Route = createFileRoute("/_app/liked")({
  loader: async ({ context: { platform } }) => {
    await preloadLikedSongs(platform.music);
  },
  pendingComponent: LikedSkeleton,
  component: LikedPage,
});

function LikedCover({ size }: { readonly size: string }) {
  return (
    <div
      aria-hidden
      className={`flex shrink-0 items-center justify-center rounded-md bg-text ${size}`}
    >
      <HeartIcon className="size-[34%] text-accent" fill="currentColor" strokeWidth={0} />
    </div>
  );
}

/** The liked songs screen: its header, whose title and cover need no data, above `children`. */
function LikedFrame({
  eyebrow,
  tracks,
  children,
}: {
  readonly eyebrow: ReactNode;
  readonly tracks: ReadonlyArray<Track>;
  readonly children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-8 px-6 pt-6 pb-12 md:px-10 md:pt-row lg:px-12">
      <CollectionHeader
        cover={<LikedCover size="size-40 sm:size-44 md:size-52 lg:size-58" />}
        eyebrow={eyebrow}
        title="Liked songs"
        subtitle={<span className="text-text-muted">Private to you</span>}
        tracks={tracks}
        {...householdControls({ tracks, label: "Liked songs" })}
      />
      {children}
    </div>
  );
}

function LikedSkeleton() {
  return (
    <LikedFrame
      eyebrow={<SkeletonLine className="font-mono text-xs/xs" bar="h-3 w-32" />}
      tracks={[]}
    >
      <TrackListSkeleton header />
    </LikedFrame>
  );
}

function LikedPage() {
  const liked = useLikedSongs();

  if (liked === undefined) return <LikedSkeleton />;

  const { tracks, failed } = liked;
  const total = tracks.reduce((sum, track) => sum + track.durationMs, 0);
  const count = liked.done ? plural(tracks.length, "song") : `${formatCount(tracks.length)}+ songs`;

  return (
    <LikedFrame
      eyebrow={`${count}${tracks.length > 0 ? ` · ${formatTotal(total)}` : ""}`}
      tracks={tracks}
    >
      {tracks.length === 0 && failed === null ? (
        <p className="max-w-dialog font-sans text-md/md text-text-muted">
          Songs you like show up here. Tap the heart on any song, or press L while it plays.
        </p>
      ) : (
        <TrackList tracks={tracks} variant="list" label="Liked songs" rowActions={householdRows} />
      )}
      {failed === null ? null : <MoreFailed message={failed.message} retry={failed.retry} />}
    </LikedFrame>
  );
}
