import { openingSeason } from "@lar-media/contracts/opening-season";
import type { PlatformSdk } from "@lar-media/sdk/promise";
import { usePlatform, usePlatformQuery } from "@lar-media/sdk/react";
import { Button } from "@lar-media/ui/components/button";
import { GuestRead } from "@lar-media/ui/components/guest-share";
import { PlayGlyph } from "@lar-media/ui/components/icons";
import { KeyHint } from "@lar-media/ui/components/key-hint";
import { unlessYielding } from "@lar-media/ui/lib/focus-policy";
import { retryOf, useAllPages } from "@lar-media/ui/lib/pages";
import { LogOutIcon } from "lucide-react";
import { useCallback, useMemo, useState } from "react";

import { EpisodeItem, Episodes } from "@/components/browse/episodes";
import { TrailerButton, VersionSelect } from "@/components/browse/title-extras";
import { TitleView } from "@/components/browse/title-view";
import { PlayerScreen } from "@/components/player/player-screen";
import { useSleepTimer } from "@/components/player/use-sleep-timer";
import { useStillWatching } from "@/components/player/use-still-watching";
import { guestPages } from "@/guest/pages";
import type {
  EpisodeFacts,
  EpisodeId,
  MediaFileId,
  PlaybackDetail,
  TitleFacts,
} from "@/lib/catalog";
import { episodeCode, facts } from "@/lib/format";
import { HOTKEYS } from "@/lib/hotkeys";
import { versionBadges } from "@/lib/media-facts";
import { useShortcuts } from "@/lib/use-shortcuts";
import { useVersionChoice } from "@/playback/use-version-choice";
import { useSignOut } from "@/session/session";

type Item = Parameters<PlatformSdk["movies"]["playback"]["get"]>[0]["item"];

type Share = { readonly sharedBy: string; readonly expiresAt: number };

/** What the guest's player plays: the shared item, or an episode of a shared show. */
interface Playing {
  readonly item: Item;
  /** The version the guest chose, or the file a file link names; the server picks otherwise. */
  readonly version: MediaFileId | undefined;
}

const NO_EPISODES: ReadonlyArray<EpisodeFacts> = [];

/**
 * A guest's page of the item their link names, drawn as a member's title page without what only
 * the household may see, and the player in place of it while they watch.
 */
export function GuestItem({ item, ...share }: Share & { readonly item: Item }) {
  const platform = usePlatform();
  const [tvRequested, setTvRequested] = useState(false);
  const requestTv = useCallback(() => setTvRequested(true), []);
  const [playing, setPlaying] = useState<Playing | null>(null);
  const result = usePlatformQuery(platform.movies.playback.get, { item: playing?.item ?? item });
  const onBack = useCallback(() => setPlaying(null), []);

  return (
    <GuestRead pages={guestPages} state={result}>
      {(detail) =>
        playing !== null && detail.versions.length > 0 ? (
          <GuestPlayer
            key={`${detail.id}:${detail.episode?.id ?? ""}`}
            detail={detail}
            tvRequested={tvRequested}
            requestTv={requestTv}
            version={playing.version}
            onBack={onBack}
          />
        ) : (
          <GuestDetail
            detail={detail}
            show={item.type === "title" && detail.kind === "show"}
            onPlay={(version) => setPlaying({ item, version })}
            onEpisode={(id) => setPlaying({ item: { type: "episode", id }, version: undefined })}
            {...share}
          />
        )
      }
    </GuestRead>
  );
}

/**
 * The shared item's page. A whole show lists its episodes; an episode or a file link shows that
 * item alone, under its show's facts.
 *
 * @param show - Whether the link names a whole show, whose episodes the guest may then pick.
 */
function GuestDetail({
  detail,
  show,
  sharedBy,
  expiresAt,
  onPlay,
  onEpisode,
}: Share & {
  readonly detail: PlaybackDetail;
  readonly show: boolean;
  readonly onPlay: (version: MediaFileId | undefined) => void;
  readonly onEpisode: (id: EpisodeId) => void;
}) {
  const leave = useSignOut();
  const choice = useVersionChoice(detail.versions);
  const { episode, versions } = detail;
  const play = versions.length === 0 ? null : () => onPlay(choice.chosen?.id);

  useShortcuts([
    {
      hotkey: HOTKEYS["title.play"],
      callback: unlessYielding(() => play?.()),
      options: { enabled: play !== null },
    },
  ]);

  const onLeave = (): void => {
    void leave().catch(() => undefined);
  };

  // An episode's link tells that episode's story in place of the show's.
  const title: TitleFacts =
    episode === null ? detail : { ...detail, overview: episode.overview ?? detail.overview };

  const playButton =
    play === null ? (
      episode === null ? null : (
        <output className="block text-body/body text-text-muted">
          This episode isn't available
        </output>
      )
    ) : (
      <KeyHint hotkey={HOTKEYS["title.play"].defaultHotkey} label="Play">
        <Button size="lg" onClick={play}>
          <PlayGlyph />
          Play
        </Button>
      </KeyHint>
    );

  const trailer =
    title.trailer === null ? null : <TrailerButton trailer={title.trailer} name={title.name} />;

  return (
    <main className="min-h-svh bg-page text-text">
      <TitleView
        title={title}
        subheading={
          episode === null ? null : (
            <h2 className="text-heading/heading font-semibold text-text">
              {episodeCode(episode)} · {episode.name}
            </h2>
          )
        }
        notice={
          <p className="text-label/label text-text-muted">
            {facts(`Shared by ${sharedBy}`, `Ends ${new Date(expiresAt).toLocaleString()}`)}
          </p>
        }
        badges={choice.chosen === null ? [] : versionBadges(choice.chosen)}
        actions={
          <>
            {playButton}
            <VersionSelect versions={versions} choice={choice} />
            {trailer}
            <Button variant="secondary" size="lg" onClick={onLeave}>
              <LogOutIcon strokeWidth={1.75} aria-hidden />
              Leave
            </Button>
          </>
        }
        episodes={show ? <SharedEpisodes show={title} onPlay={onEpisode} /> : null}
      />
    </main>
  );
}

/** A shared show's episodes, a season at a time; picking one plays it in the guest's player. */
function SharedEpisodes({
  show,
  onPlay,
}: {
  readonly show: TitleFacts;
  readonly onPlay: (id: EpisodeId) => void;
}) {
  const platform = usePlatform();

  const [seasonNumber, setSeasonNumber] = useState(
    () =>
      openingSeason({
        nextSeason: null,
        seasons: show.seasons.map((season) => season.seasonNumber),
      }) ?? 1,
  );

  const episodes = useAllPages(platform.movies.playback.episodes, (paginationOpts) => ({
    titleId: show.id,
    seasonNumber,
    paginationOpts,
  }));

  const list = episodes.status === "ready" ? episodes.rows : NO_EPISODES;

  return (
    <Episodes
      seasons={show.seasons}
      seasonNumber={seasonNumber}
      onSeason={setSeasonNumber}
      rows={episodes.status === "loading" ? null : list}
      retry={retryOf(episodes)}
    >
      {(episode) => (
        <EpisodeItem
          episode={episode}
          progress={null}
          next={false}
          render={
            <button
              type="button"
              aria-label={`Play ${episodeCode(episode)} · ${episode.name}`}
              onClick={() => onPlay(episode.id)}
            />
          }
        />
      )}
    </Episodes>
  );
}

function GuestPlayer({
  detail,
  tvRequested,
  requestTv,
  version,
  onBack,
}: {
  readonly detail: PlaybackDetail;
  readonly version: MediaFileId | undefined;
  readonly tvRequested: boolean;
  readonly requestTv: () => void;
  readonly onBack: () => void;
}) {
  const [opened] = useState(detail);

  const guest = useMemo(
    () => ({ detail: opened, onBack, tvRequested, requestTv }),
    [opened, onBack, tvRequested, requestTv],
  );

  const sleepTimer = useSleepTimer();
  const stillWatching = useStillWatching(onBack);

  return (
    <PlayerScreen
      titleId={opened.id}
      episodeId={opened.episode?.id}
      version={version}
      start="resume"
      guest={guest}
      sleepTimer={sleepTimer}
      stillWatching={stillWatching}
    />
  );
}
