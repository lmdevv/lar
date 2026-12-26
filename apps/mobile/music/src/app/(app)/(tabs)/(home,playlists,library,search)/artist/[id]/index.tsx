import { resolveArtistHero } from "@lar-media/contracts/artist-artwork";
import { ArtistId } from "@lar-media/music-core/ids";
import type { AlbumId, ArtistDetail, Track } from "@lar-media/music-core/models";
import { useLoadableArtist } from "@lar-media/sdk/react";
import { Option, Schema } from "effect";
import { LinearGradient } from "expo-linear-gradient";
import { router, useLocalSearchParams, useNavigation } from "expo-router";
import { useNavigationState } from "expo-router/react-navigation";
import { ChevronLeft } from "lucide-react-native";
import type { LucideIcon } from "lucide-react-native";
import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import type { LayoutChangeEvent, NativeScrollEvent, NativeSyntheticEvent } from "react-native";
import Animated, { FadeIn, FadeOut } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useUniwind } from "uniwind";

import { AlbumRail } from "@/components/browse/album-rail";
import { useHandedCard } from "@/components/browse/handoff";
import { ListPage } from "@/components/browse/list-page";
import { usePlayList } from "@/components/browse/play";
import { PlayShuffle } from "@/components/browse/play-shuffle";
import { openSongActions, useSongRowMenu } from "@/components/browse/rows";
import { MenuButton } from "@/components/playback/menu-button";
import { useArtAverage } from "@/components/playback/use-art-tint";
import { useSidebarControl } from "@/components/shell/sidebar-control";
import { ShowSidebarButton } from "@/components/shell/top-buttons";
import { ContentUnavailable } from "@/components/states/content-unavailable";
import { Artwork } from "@/components/ui/artwork";
import { Icon } from "@/components/ui/icon";
import { RowMore } from "@/components/ui/row";
import { SectionHeader } from "@/components/ui/section-header";
import { Text } from "@/components/ui/text";
import { useScreenOpenMark } from "@/lib/app-events";
import { bandTint } from "@/lib/art-tint";
import { artistSongLine, artistStats, hasMoreSongs } from "@/lib/artists";
import { alphaOf, clearOf } from "@/lib/color";
import { detailStateOf } from "@/lib/detail-state";
import { useArtistDetail } from "@/lib/details";
import { pageContent } from "@/lib/handoff";
import type { ArtistLine } from "@/lib/handoff";
import { fitsSideBySide } from "@/lib/layout";
import { useMusic } from "@/lib/platform";
import { artistMenu } from "@/lib/row-actions";
import { artistOpsOf } from "@/lib/row-ops";
import { useThemeColor, useThemeLength } from "@/lib/theme-color";
import { useContentCanvas, useContentLayout } from "@/lib/window-layout";
import { useNowPlaying, usePlayerActions } from "@/player";
import { useMaybeMe } from "@/session/me";

const decodeId = Schema.decodeUnknownOption(ArtistId);

const TOP_BAR_HEIGHT = 60;

const FACE_SAFE_POSITION = { top: "20%" } as const;

const BANNER_POSITION = { top: "35%" } as const;

const PHONE_FADE_LOCATIONS = [0, 0.52, 0.62, 0.76, 0.9, 1] as const;

/** How far above the iPad's name the shade starts. */
const SHADE_RAMP = 96;

/** A copy that stays sharp across a full-width header, far smaller than an original can be. */
const PHOTO_SIZE = 1280;

/** The band while its photo's color is being read, or when it cannot be. */
const BAND_FALLBACK = "#3a3a3c";

const styles = StyleSheet.create({
  portraitShadow: {
    shadowColor: "#000000",
    shadowOpacity: 0.25,
    shadowRadius: 14,
    shadowOffset: { width: 0, height: 8 },
  },
});

const statsOf = (detail: ArtistDetail): string => artistStats(detail.artist, detail.albums);

function GlassButton({
  icon,
  label,
  onPress,
}: {
  readonly icon: LucideIcon;
  readonly label: string;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      className="size-hit-target items-center justify-center rounded-full border border-border bg-glass active:opacity-60"
    >
      <Icon icon={icon} size="nav" />
    </Pressable>
  );
}

/**
 * What the artist's page can play: their top songs, nothing, or not yet known while it draws a
 * pressed row's card. A credit's card carries no pictures, so a header still pending without one
 * keeps a picture's height.
 */
type HeroPlay =
  | { readonly kind: "ready"; readonly onPlay: (shuffle: boolean) => void }
  | { readonly kind: "none" | "pending" };

/**
 * Phone artist header: prefers the portrait (then banner, then album cover) fading smoothly into
 * the page background behind centered text and full-width Play and Shuffle buttons, or a short
 * plain header when the artist has no artwork.
 */
function Hero({
  artist,
  stats,
  play,
  onNameEnd,
}: {
  readonly artist: ArtistLine;
  readonly stats: string;
  readonly play: HeroPlay;
  /** Hears how far down the page the name and counts end. */
  readonly onNameEnd: (event: LayoutChangeEvent) => void;
}) {
  const [loadable, markFailed] = useLoadableArtist(artist);
  const hero = resolveArtistHero(loadable, "portrait");
  const insets = useSafeAreaInsets();
  const content = useContentCanvas();
  const hasPicture = hero.kind !== "none";
  const pending = play.kind === "pending";
  const onPlay = play.kind === "ready" ? play.onPlay : () => undefined;

  return (
    <View>
      {hasPicture ? (
        <View className="absolute inset-x-0 top-0 h-ios-480 overflow-hidden" pointerEvents="none">
          <Artwork
            url={hero.url}
            contentPosition={hero.kind === "portrait" ? FACE_SAFE_POSITION : "center"}
            recyclingKey={`${artist.id}:${hero.kind}`}
            resolution={PHOTO_SIZE}
            className="size-full"
            onFailed={markFailed}
          />
          <LinearGradient
            colors={[
              clearOf(content),
              clearOf(content),
              alphaOf(content, 0.14),
              alphaOf(content, 0.5),
              alphaOf(content, 0.84),
              content,
            ]}
            locations={PHONE_FADE_LOCATIONS}
            style={StyleSheet.absoluteFill}
            pointerEvents="none"
          />
        </View>
      ) : null}
      <View
        className={`justify-end px-6 ${hasPicture || pending ? "min-h-ios-480" : "min-h-ios-256"}`}
        style={{ paddingTop: insets.top + TOP_BAR_HEIGHT }}
        onLayout={onNameEnd}
      >
        <Text
          variant="display"
          accessibilityRole="header"
          accessibilityState={{ busy: pending }}
          numberOfLines={2}
          className="text-center"
        >
          {artist.name}
        </Text>
        <Text
          variant="calloutMedium"
          tone={hasPicture ? "default" : "muted"}
          className={`mt-1 text-center ${hasPicture ? "opacity-75" : ""}`}
        >
          {stats}
        </Text>
      </View>
      {play.kind === "none" ? (
        <View className="h-6" />
      ) : (
        <View className="px-page pt-4 pb-6">
          <PlayShuffle
            pending={pending}
            onPlay={() => onPlay(false)}
            onShuffle={() => onPlay(true)}
          />
        </View>
      )}
    </View>
  );
}

/**
 * Edge-to-edge iPad artist header: prefers the banner (or album cover) with a light lower shade,
 * falls back to a portrait-only color band with a 200pt circular photo, or renders a short plain
 * header when the artist has no artwork.
 */
function TabletHero({
  artist,
  stats,
  play,
}: {
  readonly artist: ArtistLine;
  readonly stats: string;
  readonly play: HeroPlay;
}) {
  const [loadable, markFailed] = useLoadableArtist(artist);
  const hero = resolveArtistHero(loadable, "banner");
  const insets = useSafeAreaInsets();
  const { width, edge } = useContentLayout();
  const { theme } = useUniwind();
  const content = useContentCanvas();
  const darkCanvas = useThemeColor("--color-dark-canvas");
  const artSize = useThemeLength("--spacing-ios-200");
  const gap = useThemeLength("--spacing-ios-28");
  const button = useThemeLength("--spacing-ios-160");
  const buttonGap = useThemeLength("--spacing-3");
  const beside = fitsSideBySide(width, edge, { art: artSize, gap, text: 2 * button + buttonGap });
  const average = useArtAverage(hero.kind === "portrait" ? hero.url : null);
  const pending = play.kind === "pending";
  const onPlay = play.kind === "ready" ? play.onPlay : () => undefined;
  const overArt = hero.kind !== "none";
  const topPadding = insets.top + TOP_BAR_HEIGHT + 16;

  const textAndActions = (
    <View className={hero.kind === "portrait" && beside ? "min-w-0 flex-1 gap-4" : "gap-4"}>
      <View className="gap-1.5">
        <Text
          variant="figure"
          tone={overArt ? "overArt" : "default"}
          accessibilityRole="header"
          accessibilityState={{ busy: pending }}
          numberOfLines={2}
          adjustsFontSizeToFit
          minimumFontScale={0.6}
        >
          {artist.name}
        </Text>
        <Text variant="calloutMedium" tone={overArt ? "overArt" : "muted"}>
          {stats}
        </Text>
      </View>
      {play.kind === "none" ? null : (
        <PlayShuffle
          width="natural"
          overArt={overArt}
          pending={pending}
          onPlay={() => onPlay(false)}
          onShuffle={() => onPlay(true)}
        />
      )}
    </View>
  );

  if (hero.kind === "none") {
    return (
      <View
        className={`justify-end px-page pb-6 ${pending ? "min-h-ios-440" : "min-h-ios-208"}`}
        style={{ paddingTop: topPadding }}
      >
        {textAndActions}
      </View>
    );
  }

  if (hero.kind === "portrait") {
    return (
      <View
        className="min-h-ios-350 justify-end overflow-hidden px-page pb-ios-28"
        style={{
          paddingTop: topPadding,
          backgroundColor: average === null ? BAND_FALLBACK : bandTint(average),
        }}
      >
        <LinearGradient
          colors={[alphaOf("#ffffff", 0.06), alphaOf(content, theme === "dark" ? 0.4 : 0)]}
          style={StyleSheet.absoluteFill}
          pointerEvents="none"
        />
        <View className={beside ? "flex-row items-end gap-ios-28" : "gap-6"}>
          <View className="shrink-0 rounded-full" style={styles.portraitShadow}>
            <Artwork
              url={hero.url}
              contentPosition={FACE_SAFE_POSITION}
              recyclingKey={`${artist.id}:portrait`}
              className="size-ios-200 rounded-full"
              onFailed={markFailed}
            />
          </View>
          {textAndActions}
        </View>
      </View>
    );
  }

  return (
    <View className="min-h-ios-440 justify-end overflow-hidden" style={{ paddingTop: topPadding }}>
      <Artwork
        url={hero.url}
        contentPosition={BANNER_POSITION}
        recyclingKey={`${artist.id}:${hero.kind}`}
        resolution={PHOTO_SIZE}
        className="absolute inset-0"
        onFailed={markFailed}
      />
      {/* The shade follows the text's height, so each line of a long name keeps 3:1 over a white
          cover, and the smaller counts 4.5:1. */}
      <LinearGradient
        colors={[clearOf(darkCanvas), alphaOf(darkCanvas, 0.15), alphaOf(darkCanvas, 0.48)]}
        style={{ height: SHADE_RAMP }}
        pointerEvents="none"
      />
      <View className="px-page pb-ios-28">
        <LinearGradient
          colors={[alphaOf(darkCanvas, 0.48), alphaOf(darkCanvas, 0.68)]}
          style={StyleSheet.absoluteFill}
          pointerEvents="none"
        />
        {textAndActions}
      </View>
    </View>
  );
}

/**
 * One of the artist's first songs: its album and year, after the song's artists when it credits
 * anyone else, as a song they share or feature on does.
 */
function TopSong({
  track,
  artistId,
  rank,
  year,
  last,
  active,
  onPress,
}: {
  readonly track: Track;
  readonly artistId: ArtistId;
  readonly rank: number;
  readonly year: number | null;
  readonly last: boolean;
  readonly active: boolean;
  readonly onPress: () => void;
}) {
  const subtitle = artistSongLine(track, artistId, year);
  const menu = useSongRowMenu(track);

  return (
    <View className="h-row-touch flex-row items-center gap-3 px-page">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${String(rank)}. ${track.title}, ${subtitle}`}
        onPress={onPress}
        onPressIn={menu.onPressIn}
        className="h-full min-w-0 flex-1 active:opacity-60"
      >
        {menu.menuAround(
          <View className="h-full flex-row items-center gap-3">
            <Text variant="label" tone="muted" className="w-mobile-edge text-center">
              {String(rank)}
            </Text>
            <Artwork
              url={track.artUrl}
              recyclingKey={track.id}
              className="size-hit-target shrink-0 rounded-sm"
            />
            <View
              className={`h-full min-w-0 flex-1 justify-center ${last ? "" : "border-b border-border"}`}
            >
              <Text
                variant={active ? "bodyStrong" : "bodyMedium"}
                tone={active ? "accent" : "default"}
                numberOfLines={1}
              >
                {track.title}
              </Text>
              <Text variant="secondary" tone="muted" numberOfLines={1}>
                {subtitle}
              </Text>
            </View>
          </View>,
        )}
      </Pressable>
      <View className={`h-full w-8 justify-center ${last ? "" : "border-b border-border"}`}>
        <RowMore label={`More, ${track.title}`} onPress={() => openSongActions(track)} />
      </View>
    </View>
  );
}

function TopBar({
  name,
  collapsed,
  menu,
}: {
  readonly name: string;
  readonly collapsed: boolean;
  readonly menu: ReactNode;
}) {
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const stacked = useNavigationState((state) => state.index > 0);
  const sidebar = useSidebarControl();
  const showSidebar = sidebar?.placement === "hidden";
  const canGoBack = stacked || navigation.canGoBack();

  return (
    <View
      className="absolute inset-x-0 top-0"
      style={{ paddingTop: insets.top }}
      pointerEvents="box-none"
    >
      {collapsed ? (
        <Animated.View
          entering={FadeIn.duration(180)}
          exiting={FadeOut.duration(120)}
          className="absolute inset-0 border-b border-border bg-content"
          pointerEvents="none"
        />
      ) : null}
      <View
        className="h-ios-60 flex-row items-center justify-between px-4"
        pointerEvents="box-none"
      >
        <View className="flex-row items-center gap-2" pointerEvents="box-none">
          {showSidebar ? <ShowSidebarButton onPress={sidebar.toggle} /> : null}
          {canGoBack ? (
            <GlassButton icon={ChevronLeft} label="Back" onPress={() => router.back()} />
          ) : null}
        </View>
        {collapsed ? (
          <Animated.View
            entering={FadeIn.duration(180)}
            exiting={FadeOut.duration(120)}
            className={`absolute items-center ${showSidebar && canGoBack ? "inset-x-ios-120" : "inset-x-ios-72"}`}
            pointerEvents="none"
          >
            <Text variant="bodyStrong" numberOfLines={1}>
              {name}
            </Text>
          </Animated.View>
        ) : null}
        {menu === null || menu === undefined ? (
          <View className="size-hit-target" />
        ) : (
          <View className="size-hit-target items-center justify-center rounded-full border border-border bg-glass">
            {menu}
          </View>
        )}
      </View>
    </View>
  );
}

function Artist({ artistId }: { readonly artistId: ArtistId }) {
  const handed = useHandedCard("artist", artistId);

  const content = pageContent(
    artistId,
    handed,
    detailStateOf(useArtistDetail(artistId), "Couldn’t load this artist."),
    (detail) => detail.artist.id,
  );

  const openMark = useScreenOpenMark("artist", artistId, content.kind === "ready");

  const music = useMusic();
  const playingId = useNowPlaying().nowPlaying?.trackId ?? null;
  const { playFrom, playAll } = usePlayList();
  const { playNext } = usePlayerActions();
  const insets = useSafeAreaInsets();
  const { tablet } = useContentLayout();
  const [nameEnd, setNameEnd] = useState(Number.POSITIVE_INFINITY);
  const [collapsed, setCollapsed] = useState(false);

  const me = useMaybeMe();

  // The core drops a request whose lookup already ran, and any from a guest.
  const wantsArtwork =
    me !== null &&
    me.role !== "guest" &&
    content.kind === "ready" &&
    ((content.detail.artist.portraitUrl ?? null) === null ||
      (content.detail.artist.coverUrl ?? null) === null);

  useEffect(() => {
    if (wantsArtwork) void music.artists.requestArtwork({ artistId }).catch(() => undefined);
  }, [artistId, music, wantsArtwork]);

  if (content.kind === "unavailable" || content.kind === "failed") {
    return <ContentUnavailable kind="artist" state={content} />;
  }

  const detail = content.kind === "ready" ? content.detail : undefined;
  const artist = detail?.artist ?? (content.kind === "loading" ? content.card : null);
  // A space keeps the line's height until the answer brings the artist's albums and songs.
  const stats = detail === undefined ? " " : statsOf(detail);
  const tracks = detail?.topTracks ?? [];
  const more = detail !== undefined && hasMoreSongs(detail.artist, tracks);
  const trackIds = tracks.map((track) => track.id);
  const artistOps = artistOpsOf({ playNext, playAll }, trackIds);

  const years = new Map<AlbumId, number | null>(
    (detail?.albums ?? []).map((album) => [album.id, album.year]),
  );

  const onScroll = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const next = event.nativeEvent.contentOffset.y > nameEnd - insets.top - TOP_BAR_HEIGHT;

    if (next !== collapsed) setCollapsed(next);
  };

  // The page's More shows once the artist has songs to act on, as it did before rows had menus.
  const menuItems = artistMenu(artistOps).flatMap((entry) =>
    entry.kind === "action" && !entry.disabled
      ? [{ title: entry.title, icon: entry.icon, onPress: () => void entry.run() }]
      : [],
  );

  const menu = menuItems.length === 0 ? null : <MenuButton label="More" items={menuItems} />;

  const play: HeroPlay =
    detail === undefined
      ? { kind: "pending" }
      : tracks.length === 0
        ? { kind: "none" }
        : { kind: "ready", onPlay: (shuffle) => playAll(trackIds, shuffle) };

  const onNameEnd = (event: LayoutChangeEvent) => setNameEnd(event.nativeEvent.layout.height);

  const top = tablet ? (
    artist === null ? (
      <View className="h-ios-440 bg-surface" />
    ) : (
      <View onLayout={onNameEnd}>
        <TabletHero artist={artist} stats={stats} play={play} />
      </View>
    )
  ) : artist === null ? (
    <View>
      <View className="h-ios-480 bg-surface" />
      <View className="h-ios-88" />
    </View>
  ) : (
    <Hero artist={artist} stats={stats} play={play} onNameEnd={onNameEnd} />
  );

  return (
    <View className="flex-1 bg-content">
      <ListPage
        bar={null}
        data={tracks}
        extraData={playingId}
        keyExtractor={(track) => track.id}
        onScroll={onScroll}
        scrollEventThrottle={16}
        contentInsetAdjustmentBehavior="never"
        header={
          <>
            {top}
            {tracks.length === 0 && !more ? null : (
              <View className={`px-page ${tablet ? "pt-6" : "pt-1"}`}>
                <SectionHeader
                  title="Songs"
                  action={
                    more
                      ? {
                          kind: "chevron",
                          onPress: () =>
                            router.push({
                              pathname: "/artist/[id]/songs",
                              params: { id: artistId },
                            }),
                        }
                      : undefined
                  }
                />
              </View>
            )}
          </>
        }
        footer={
          detail === undefined || detail.albums.length === 0 ? null : (
            <View className="px-page pt-3">
              <AlbumRail title="Albums" albums={detail.albums} size="artist" />
            </View>
          )
        }
        renderItem={({ item, index }) => (
          <TopSong
            track={item}
            artistId={artistId}
            rank={index + 1}
            year={years.get(item.albumId) ?? null}
            last={index === tracks.length - 1}
            active={item.id === playingId}
            onPress={() => playFrom(trackIds, index)}
          />
        )}
      />
      <TopBar name={artist?.name ?? ""} collapsed={collapsed} menu={menu} />
      {openMark}
    </View>
  );
}

export default function ArtistScreen() {
  const artistId = Option.getOrNull(decodeId(useLocalSearchParams().id));

  return artistId === null ? (
    <ListPage bar={{ title: "Artist" }} data={[]} renderItem={() => null} />
  ) : (
    <Artist key={artistId} artistId={artistId} />
  );
}
