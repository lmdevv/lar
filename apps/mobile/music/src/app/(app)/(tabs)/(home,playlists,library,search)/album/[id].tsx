import { AlbumId } from "@lar-media/music-core/ids";
import type { AlbumDetail, ArtistId } from "@lar-media/music-core/models";
import { Option, Schema } from "effect";
import { router, useLocalSearchParams } from "expo-router";
import { Ellipsis } from "lucide-react-native";
import { View } from "react-native";

import { ArtistMenu } from "@/components/browse/artist-menu";
import { DetailHeader } from "@/components/browse/detail-header";
import { useHandedCard, useHandoff } from "@/components/browse/handoff";
import { ListPage } from "@/components/browse/list-page";
import { usePlayList } from "@/components/browse/play";
import { PlayShuffle } from "@/components/browse/play-shuffle";
import { openArtist } from "@/components/browse/open-page";
import { TrackRow } from "@/components/browse/rows";
import { DownloadButton } from "@/components/downloads/download-button";
import { OfflineCollectionPage } from "@/components/downloads/offline-collection";
import { ContentUnavailable } from "@/components/states/content-unavailable";
import { OfflineNotice } from "@/components/states/offline-notice";
import { Artwork } from "@/components/ui/artwork";
import { IconButton } from "@/components/ui/icon-button";
import { Text } from "@/components/ui/text";
import { albumMeta } from "@/lib/album-meta";
import { useScreenOpenMark } from "@/lib/app-events";
import { creditArtists, creditText } from "@lar-media/music-core/credits";
import { useAlbumDetail } from "@/lib/details";
import { detailStateOf } from "@/lib/detail-state";
import { creditedArtist, pageContent } from "@/lib/handoff";
import type { AlbumLine } from "@/lib/handoff";
import { offlineAlbum } from "@/lib/offline-library";
import { useContentLayout } from "@/lib/window-layout";
import { useNowPlaying } from "@/player";
import { useServerReach } from "@/session/server-reach";

const decodeId = Schema.decodeUnknownOption(AlbumId);

const ARTIST_LINES = {
  phone: { variant: "bodyMedium", link: "", text: "text-center" },
  tablet: { variant: "subtitle", link: "self-start", text: "" },
} as const;

/** How a header line is laid out on a phone and on an iPad. */
type HeaderLayout = keyof typeof ARTIST_LINES;

/**
 * The album's artists, which open the artist, or a menu of them when it credits several. Drawn
 * from a pressed row's card, before the answer, they are text that opens nothing.
 */
function ArtistLink({
  album,
  detail,
  layout,
}: {
  readonly album: AlbumLine;
  readonly detail: AlbumDetail | null;
  readonly layout: HeaderLayout;
}) {
  const line = ARTIST_LINES[layout];
  const artists = creditText(detail?.album ?? album);
  const handoff = useHandoff("artist");

  const text = (
    <Text variant={line.variant} tone="accent" className={line.text}>
      {artists}
    </Text>
  );

  if (detail === null) return text;

  const cardOf = (id: ArtistId) =>
    creditedArtist(
      id,
      creditArtists(detail.album).find((credit) => credit.artistId === id)?.name ?? artists,
    );

  return (
    <ArtistMenu
      item={detail.album}
      label={`Artist, ${artists}`}
      className={line.link}
      onPressIn={(id) => handoff.pressing(cardOf(id))}
      onOpen={(id, press) => {
        handoff.pressing(cardOf(id));
        openArtist({ id }, press);
      }}
    >
      {text}
    </ArtistMenu>
  );
}

/**
 * The album's art, title, artists, facts, and Play and Shuffle. Before the answer, `album` is the
 * pressed row's card: the facts line holds its place empty, and Play and Shuffle show as busy.
 */
function AlbumHeader({
  album,
  detail,
  layout,
  onPlay,
}: {
  readonly album: AlbumLine;
  readonly detail: AlbumDetail | null;
  readonly layout: HeaderLayout;
  readonly onPlay: (shuffle: boolean) => void;
}) {
  const shown = detail?.album ?? album;
  // A space keeps the line's height until the answer brings the album's genre, songs, and length.
  const facts = detail === null ? " " : albumMeta(detail);
  const pending = detail === null;
  const artists = <ArtistLink album={album} detail={detail} layout={layout} />;

  if (layout === "tablet") {
    return (
      <DetailHeader
        art={{ url: shown.artUrl, recyclingKey: shown.id }}
        facts={facts}
        title={shown.title}
        busy={pending}
        actions={
          <PlayShuffle
            width="natural"
            pending={pending}
            onPlay={() => onPlay(false)}
            onShuffle={() => onPlay(true)}
          />
        }
      >
        {artists}
      </DetailHeader>
    );
  }

  return (
    <>
      <View className="items-center gap-2 pb-4">
        <Artwork url={shown.artUrl} recyclingKey={shown.id} className="size-ios-192 rounded-lg" />
        <Text
          variant="title"
          className="text-center"
          accessibilityRole="header"
          accessibilityState={{ busy: pending }}
        >
          {shown.title}
        </Text>
        {artists}
        <Text variant="mono" tone="muted" className="text-center">
          {facts}
        </Text>
      </View>
      <PlayShuffle
        className="pb-3"
        pending={pending}
        onPlay={() => onPlay(false)}
        onShuffle={() => onPlay(true)}
      />
    </>
  );
}

function Album({ albumId }: { readonly albumId: AlbumId }) {
  const handed = useHandedCard("album", albumId);

  const content = pageContent(
    albumId,
    handed,
    detailStateOf(useAlbumDetail(albumId), "Couldn’t load this album."),
    (detail) => detail.album.id,
  );

  const openMark = useScreenOpenMark("album", albumId, content.kind === "ready");

  const playingId = useNowPlaying().nowPlaying?.trackId ?? null;
  const { playFrom, playAll } = usePlayList();
  const reach = useServerReach();
  const { tablet } = useContentLayout();

  if (content.kind === "loading" && reach !== "online") {
    return (
      <OfflineCollectionPage kind="album" find={(library) => offlineAlbum(library, albumId)} />
    );
  }

  if (content.kind === "unavailable" || content.kind === "failed") {
    return <ContentUnavailable kind="album" state={content} />;
  }

  const detail = content.kind === "ready" ? content.detail : null;
  const album = detail?.album ?? (content.kind === "loading" ? content.card : null);
  const tracks = detail?.tracks ?? [];
  const trackIds = tracks.map((track) => track.id);

  return (
    <>
      <ListPage
        bar={
          detail === null
            ? {}
            : {
                trailing: (
                  <>
                    <DownloadButton
                      target={{ kind: "album", id: albumId }}
                      title={detail.album.title}
                    />
                    <IconButton
                      icon={Ellipsis}
                      label="Album actions"
                      onPress={() =>
                        router.push({ pathname: "/album/[id]/actions", params: { id: albumId } })
                      }
                    />
                  </>
                ),
              }
        }
        data={tracks}
        extraData={playingId}
        keyExtractor={(track) => track.id}
        header={
          album === null ? null : (
            <View className="px-page">
              <OfflineNotice variant="bar" className="pb-4" />
              <AlbumHeader
                album={album}
                detail={detail}
                layout={tablet ? "tablet" : "phone"}
                onPlay={(shuffle) => playAll(trackIds, shuffle)}
              />
            </View>
          )
        }
        renderItem={({ item, index }) => (
          <TrackRow
            song={item}
            artUrl={item.artUrl}
            active={item.id === playingId}
            onPress={() => playFrom(trackIds, index)}
          />
        )}
      />
      {openMark}
    </>
  );
}

export default function AlbumScreen() {
  const albumId = Option.getOrNull(decodeId(useLocalSearchParams().id));

  return albumId === null ? (
    <ListPage bar={{ title: "Album" }} data={[]} renderItem={() => null} />
  ) : (
    <Album key={albumId} albumId={albumId} />
  );
}
