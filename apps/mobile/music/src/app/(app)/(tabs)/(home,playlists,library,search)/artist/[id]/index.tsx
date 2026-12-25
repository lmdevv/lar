import { resolveArtistHero } from "@lar-media/contracts/artist-artwork";
import type { ArtistHero } from "@lar-media/contracts/artist-artwork";
import { useLoadableArtist } from "@lar-media/sdk/react";
import { ArtistId } from "@/lib/ids";
import type { AlbumId } from "@/lib/models";
import type { ArtistDetail, Track } from "@/lib/models";
import { useArtistDetail } from "@/lib/details";
import { Option, Schema } from "effect";
import { LinearGradient } from "expo-linear-gradient";
import { router, useLocalSearchParams } from "expo-router";
import { ChevronLeft, Play, Shuffle } from "lucide-react-native";
import type { LucideIcon } from "lucide-react-native";
import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import type { NativeScrollEvent, NativeSyntheticEvent } from "react-native";
import Animated, { FadeIn, FadeOut } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AlbumRail } from "@/components/browse/album-rail";
import { useHandedCard } from "@/components/browse/handoff";
import { ListPage } from "@/components/browse/list-page";
import { usePlayList } from "@/components/browse/play";
import { PlayShuffle } from "@/components/browse/play-shuffle";
import { openSongActions, useSongRowMenu } from "@/components/browse/rows";
import { artistOpsOf } from "@/lib/row-ops";
import { MenuButton } from "@/components/playback/menu-button";
import { ContentUnavailable } from "@/components/states/content-unavailable";
import { ArtistAvatar } from "@/components/ui/artist-avatar";
import { Artwork } from "@/components/ui/artwork";
import { Icon } from "@/components/ui/icon";
import { RowMore } from "@/components/ui/row";
import { SectionHeader } from "@/components/ui/section-header";
import { Text } from "@/components/ui/text";
import { useScreenOpenMark } from "@/lib/app-events";
import { placeholderColors } from "@/lib/art";
import { artistMenu } from "@/lib/row-actions";
import { clearOf } from "@/lib/color";
import { detailStateOf } from "@/lib/detail-state";
import { pageContent } from "@/lib/handoff";
import type { ArtistLine } from "@/lib/handoff";
import { artistSongLine, artistStats, hasMoreSongs } from "@/lib/artists";
import { fitsSideBySide } from "@/lib/layout";
import { useMusic } from "@/lib/platform";
import { useThemeColor, useThemeLength } from "@/lib/theme-color";
import { useContentLayout } from "@/lib/window-layout";
import { useNowPlaying, usePlayerActions } from "@/player";
import { useMaybeMe } from "@/session/me";

const decodeId = Schema.decodeUnknownOption(ArtistId);

const HERO_HEIGHT = 440;

const FACE_SAFE_POSITION = { top: "20%" } as const;

const AMBIENT_BLUR_RADIUS = 40;

const SCRIM_STOPS = [
  { from: 0.38, to: 0.72 },
  { from: 0.55, to: 1 },
] as const;

const statsOf = (detail: ArtistDetail): string => artistStats(detail.artist, detail.albums);

function GlassButton({
  icon,
  label,
  size = "nav",
  pending = false,
  onPress,
}: {
  readonly icon: LucideIcon;
  readonly label: string;
  readonly size?: "nav" | "inline";
  /** While what it acts on is still loading: it shows muted and ignores presses. */
  readonly pending?: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: pending, busy: pending }}
      disabled={pending}
      onPress={onPress}
      className={`size-hit-target items-center justify-center rounded-full border border-border bg-glass active:opacity-60 ${pending ? "opacity-muted" : ""}`}
    >
      <Icon icon={icon} size={size} />
    </Pressable>
  );
}

/**
 * What the artist's page can play: their top songs, nothing, or not yet known while it draws a
 * pressed row's card.
 */
type HeroPlay =
  | { readonly kind: "ready"; readonly onPlay: (shuffle: boolean) => void }
  | {
      readonly kind: "none" | "pending";
    };

interface HeroBackdropProps {
  readonly artistId: string;
  readonly hero: ArtistHero;
  readonly surface: "phone" | "tablet";
  /** Hears the image that failed to load. */
  readonly onFailed: (url: string) => void;
}

function HeroBackdropLayer({ artistId, hero, surface, onFailed }: HeroBackdropProps) {
  const tablet = surface === "tablet";
  const ambient = hero.kind === "album" || (hero.kind === "portrait" && tablet);

  if (hero.kind === "monogram") {
    return (
      <>
        <LinearGradient
          colors={placeholderColors(artistId)}
          start={{ x: 0, y: 0 }}
          end={{ x: 1, y: 1 }}
          style={StyleSheet.absoluteFill}
        />
        <View className="absolute inset-0 bg-dark-canvas/25" pointerEvents="none" />
      </>
    );
  }

  return (
    <>
      {/* A blurred image loads the copy its avatar does; a sharp one the largest. */}
      <Artwork
        url={hero.url}
        resolution={ambient ? 384 : 1280}
        contentPosition={hero.kind === "portrait" ? FACE_SAFE_POSITION : "center"}
        blurRadius={ambient ? AMBIENT_BLUR_RADIUS : undefined}
        recyclingKey={`${artistId}:${hero.kind}`}
        className="absolute inset-0"
        onFailed={onFailed}
      />
      {/* The iPad's text starts above the scrim, so its hero is dimmed whatever the image. */}
      {ambient || tablet ? (
        <View className="absolute inset-0 bg-dark-canvas/40" pointerEvents="none" />
      ) : null}
    </>
  );
}

function HeroBackdrop(props: HeroBackdropProps) {
  const scrim = useThemeColor("--color-scrim");

  return (
    <>
      <HeroBackdropLayer {...props} />
      {SCRIM_STOPS.map((stop) => (
        <LinearGradient
          key={stop.from}
          colors={[clearOf(scrim), scrim, scrim]}
          locations={[stop.from, stop.to, 1]}
          style={StyleSheet.absoluteFill}
          pointerEvents="none"
        />
      ))}
    </>
  );
}

/**
 * The phone artist hero across all four presentation states: full-bleed widescreen banner with an
 * optional circular portrait badge, full-bleed face-safe portrait, blurred ambient album backdrop
 * with a circular avatar, or deterministic gradient monogram.
 */
function Hero({
  artist,
  stats,
  play,
}: {
  readonly artist: ArtistLine;
  readonly stats: string;
  readonly play: HeroPlay;
}) {
  const [loadable, markFailed] = useLoadableArtist(artist);
  const hero = resolveArtistHero(loadable);
  const pending = play.kind === "pending";
  const onPlay = play.kind === "ready" ? play.onPlay : () => undefined;
  const centeredAvatar = hero.kind === "album" || hero.kind === "monogram";
  const bannerPortrait = hero.kind === "banner" && hero.portraitUrl !== null;

  return (
    <View className="h-ios-440 justify-end overflow-hidden px-page pb-6">
      <HeroBackdrop artistId={artist.id} hero={hero} surface="phone" onFailed={markFailed} />
      {centeredAvatar ? (
        <ArtistAvatar
          artist={loadable}
          size="lg"
          className="mb-4 self-center border border-dark-text/20"
        />
      ) : null}
      <View className="flex-row items-end gap-4">
        {bannerPortrait ? (
          <ArtistAvatar
            artist={loadable}
            size="md"
            className="shrink-0 border border-dark-text/25"
          />
        ) : null}
        <View className="min-w-0 flex-1 gap-1">
          <Text
            variant="display"
            tone="overArt"
            accessibilityRole="header"
            accessibilityState={{ busy: pending }}
            numberOfLines={2}
          >
            {artist.name}
          </Text>
          <Text variant="calloutMedium" tone="overArt">
            {stats}
          </Text>
        </View>
        {play.kind === "none" ? null : (
          <View className="flex-row items-center gap-3">
            <GlassButton
              icon={Shuffle}
              label="Shuffle"
              size="inline"
              pending={pending}
              onPress={() => onPlay(true)}
            />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Play"
              accessibilityState={{ disabled: pending, busy: pending }}
              disabled={pending}
              onPress={() => onPlay(false)}
              className={`size-ios-60 items-center justify-center rounded-full bg-accent active:opacity-80 ${pending ? "opacity-muted" : ""}`}
            >
              <Icon icon={Play} tone="onAccent" filled />
            </Pressable>
          </View>
        )}
      </View>
    </View>
  );
}

/**
 * The iPad editorial artist hero: full-bleed wide banner when dedicated cover art exists, or an
 * ambient color-wash backdrop paired with a circular artist avatar when only a portrait, album
 * cover, or monogram is available.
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
  const hero = resolveArtistHero(loadable);
  const { width, edge } = useContentLayout();
  const artSize = useThemeLength("--spacing-ios-192");
  const gap = useThemeLength("--spacing-8");
  const button = useThemeLength("--spacing-ios-160");
  const buttonGap = useThemeLength("--spacing-3");
  const beside = fitsSideBySide(width, edge, { art: artSize, gap, text: 2 * button + buttonGap });
  const banner = hero.kind === "banner";
  const pending = play.kind === "pending";
  const onPlay = play.kind === "ready" ? play.onPlay : () => undefined;

  return (
    <View className="min-h-ios-320 justify-end overflow-hidden rounded-mobile-card p-8">
      <HeroBackdrop artistId={artist.id} hero={hero} surface="tablet" onFailed={markFailed} />
      <View
        className={
          banner ? "flex-row items-end gap-5" : beside ? "flex-row items-end gap-8" : "gap-6"
        }
      >
        {banner && hero.portraitUrl === null ? null : (
          <ArtistAvatar
            artist={loadable}
            size={banner ? "md" : "xl"}
            className="shrink-0 border border-dark-text/20"
          />
        )}
        <View className={banner || beside ? "min-w-0 flex-1 gap-4" : "gap-4"}>
          <View className="gap-1">
            <Text variant="mono" tone="overArt">
              {stats.toLocaleUpperCase("en-US")}
            </Text>
            <Text
              variant="display"
              tone="overArt"
              accessibilityRole="header"
              accessibilityState={{ busy: pending }}
              numberOfLines={2}
            >
              {artist.name}
            </Text>
          </View>
          {play.kind === "none" ? null : (
            <PlayShuffle
              width="natural"
              pending={pending}
              onPlay={() => onPlay(false)}
              onShuffle={() => onPlay(true)}
            />
          )}
        </View>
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
        <GlassButton icon={ChevronLeft} label="Back" onPress={() => router.back()} />
        {collapsed ? (
          <Animated.View
            entering={FadeIn.duration(180)}
            exiting={FadeOut.duration(120)}
            className="absolute inset-x-ios-72 items-center"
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
    const next = event.nativeEvent.contentOffset.y > HERO_HEIGHT - insets.top - 60;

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

  const top = tablet ? (
    <View className="px-page pt-2 pb-6">
      {artist === null ? (
        <View className="h-ios-320 rounded-mobile-card bg-art" />
      ) : (
        <TabletHero artist={artist} stats={stats} play={play} />
      )}
    </View>
  ) : artist === null ? (
    <View className="h-ios-440 bg-art" />
  ) : (
    <Hero artist={artist} stats={stats} play={play} />
  );

  return (
    <View className="flex-1 bg-content">
      <ListPage
        bar={tablet ? { trailing: menu } : null}
        data={tracks}
        extraData={playingId}
        keyExtractor={(track) => track.id}
        onScroll={tablet ? undefined : onScroll}
        scrollEventThrottle={tablet ? undefined : 16}
        contentInsetAdjustmentBehavior={tablet ? undefined : "never"}
        header={
          <>
            {top}
            {tracks.length === 0 && !more ? null : (
              <View className="px-page pt-1">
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
      {tablet ? null : <TopBar name={artist?.name ?? ""} collapsed={collapsed} menu={menu} />}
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
