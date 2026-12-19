import { usePlatform } from "@lar-media/sdk/react";
import type { Following } from "@lar-media/sdk/react/video-playlist";
import { useFirstRows } from "@lar-media/ui/lib/pages";
import type { PlayerScreenProps } from "@/components/player/player-screen";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { Schema } from "effect";
import { useCallback, useState } from "react";

import { PlayerScreen } from "@/components/player/player-screen";
import { useSleepTimer } from "@/components/player/use-sleep-timer";
import { useStillWatching } from "@/components/player/use-still-watching";
import type { EpisodeId as EpisodeKey } from "@/lib/catalog";
import { asTitleId } from "@/lib/catalog";

const EpisodeId = Schema.NonEmptyString.pipe(Schema.brand("Id<episodes>"));

const MediaFileId = Schema.NonEmptyString.pipe(Schema.brand("Id<mediaFiles>"));

const WatchSearch = Schema.Struct({
  playlistItem: Schema.optionalKey(
    Schema.NonEmptyString.pipe(Schema.brand("Id<videoPlaylistItems>")),
  ),
  episodeId: Schema.optionalKey(EpisodeId),
  version: Schema.optionalKey(MediaFileId),
  start: Schema.optionalKey(Schema.Literals(["0", "resume"])),
});

/**
 * Playback of a movie or episode: `/watch/<titleId>?episodeId=…&version=…&start=0`. A remount
 * starts a new playback; a change of version does not remount, as the player switches files itself.
 * The sleep timer and the count behind "Are you still watching?" live here, above the player, so
 * they carry on into the next episode and end when the viewer leaves.
 */
export const Route = createFileRoute("/watch/$titleId")({
  params: {
    parse: (raw) => ({ titleId: asTitleId(raw.titleId) }),
    stringify: (params) => ({ titleId: params.titleId }),
  },
  validateSearch: Schema.toStandardSchemaV1(WatchSearch),
  head: () => ({ meta: [{ title: "Watch · Lar Movies" }] }),
  component: WatchPage,
});

function WatchPage() {
  const { titleId } = Route.useParams();
  const search = Route.useSearch();
  const sleepTimer = useSleepTimer();
  const [continuation, setContinuation] = useState<EpisodeKey | null>(null);
  const [playing, setPlaying] = useState(search.episodeId);

  if (playing !== search.episodeId) {
    setPlaying(search.episodeId);

    if (continuation !== search.episodeId) setContinuation(null);
  }

  const navigate = useNavigate();

  const toTitle = useCallback(() => {
    void navigate({ to: "/title/$titleId", params: { titleId } });
  }, [navigate, titleId]);

  const stillWatching = useStillWatching(toTitle);

  const props = {
    titleId,
    episodeId: search.episodeId,
    version: search.version,
    start: search.start,
    continuing: continuation === search.episodeId,
    onContinueTo: setContinuation,
    sleepTimer,
    stillWatching,
  };

  return search.playlistItem === undefined ? (
    <PlayerScreen key={`${titleId}:${search.episodeId ?? ""}`} {...props} />
  ) : (
    <PlaylistPlayer
      key={`${titleId}:${search.episodeId ?? ""}:${search.playlistItem}`}
      itemId={search.playlistItem}
      {...props}
    />
  );
}

function PlaylistPlayer({
  itemId,
  ...props
}: PlayerScreenProps & { readonly itemId: Following["itemId"] }) {
  const { movies } = usePlatform();

  const following = useFirstRows(
    movies.playlists.following,
    (paginationOpts) => ({ itemId, paginationOpts }),
    1,
    5,
  );

  const next = following.status === "ready" ? following.rows[0] : undefined;

  const pending =
    following.status === "loading" ||
    (following.status === "ready" &&
      next === undefined &&
      (following.next.kind === "loading" || following.next.kind === "more"));

  return <PlayerScreen {...props} playlistNext={pending ? "loading" : (next ?? null)} />;
}
