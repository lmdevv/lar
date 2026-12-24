import type { AlbumCard, ArtistCard, Playlist } from "@lar-media/music-core/models";
import { router, useNavigation } from "expo-router";
import { useEffect, useEffectEvent, useRef } from "react";
import type { ReactElement } from "react";
import { View } from "react-native";

import { useSongDownloadLine } from "@/components/downloads/song-download";
import { Row, RowChevron, RowMore } from "@/components/ui/row";
import type { AccessibilityAction } from "@/components/ui/row";
import { creditText } from "@lar-media/music-core/credits";
import type { AlbumLine, ArtistLine, PressedCards, PressedKind } from "@/lib/handoff";
import { showsPageOf } from "@/lib/page-route";
import { useMusic } from "@/lib/platform";
import { artistMenu, loadingActions } from "@/lib/row-actions";
import { artistOpsOf } from "@/lib/row-ops";
import { songSheetParams } from "@/lib/song-sheet";
import type { SheetSong, SongSheetOrigin } from "@/lib/song-sheet";
import { usePlayerActions } from "@/player";

import { useHandoff } from "./handoff";
import { openPage, pageHref } from "./open-page";
import type { Press } from "./open-page";
import { usePlayList } from "./play";
import { choose, RowMenuLink, useRowMenu } from "./row-menu";
import type { PreviewTarget } from "./row-menu";

/** Opens Song actions (A11) for `song`. */
export const openSongActions = (song: SheetSong, origin: SongSheetOrigin = "row"): void => {
  router.push({ pathname: "/song/[id]/actions", params: songSheetParams(song, origin) });
};

/** The press handlers of a row or card that opens a page. */
interface OpenPress {
  /** The finger went down: hands the card to the page and starts the page's queries. */
  readonly onPressIn: () => void;
  /** Hands the card again, for a press with no touch first (VoiceOver), and opens the page. */
  readonly onPress: (press?: Press) => void;
}

/** What a row or card that opens a page needs: its presses, and its menu around its content. */
export interface PageRow {
  readonly press: OpenPress;
  /** Wraps the content in the menu, with a preview of the item. */
  readonly menuAround: (content: ReactElement) => ReactElement;
  /** What VoiceOver says after the label. */
  readonly accessibilityHint: string;
}

/**
 * What a control that opens the page of `kind` for `card` spreads and wraps. The finger going down
 * hands the card to the page, starts its queries, and arms the row's menu; touching and holding
 * shows the menu over a compact preview card of the item, and tapping the preview opens its page.
 * `beforeOpen` runs before the page opens, from a tap or from its preview, such as a search result
 * that remembers the search.
 */
export const usePageRow = <Kind extends PressedKind>(
  kind: Kind,
  card: PressedCards[Kind],
  target: Extract<PreviewTarget, { readonly kind: Kind }>,
  beforeOpen?: () => void,
): PageRow => {
  const handoff = useHandoff(kind);
  const menu = useRowMenu(target);
  const navigation = useNavigation();
  const href = pageHref(kind, card.id);
  const tapped = useRef(false);
  const runBeforeOpen = useEffectEvent(() => beforeOpen?.());
  const armed = menu.entries !== null && beforeOpen !== undefined;

  // A preview opens the page itself, with no press to hook: while the row is armed, its screen
  // losing focus to this record's page means the preview opened it.
  useEffect(() => {
    if (!armed) return undefined;

    return navigation.addListener("blur", () => {
      if (!tapped.current && showsPageOf(navigation.getState(), kind, card.id)) runBeforeOpen();
    });
  }, [armed, navigation, kind, card.id]);

  return {
    press: {
      onPressIn: () => {
        tapped.current = false;
        handoff.pressing(card);
        menu.arm();
      },
      onPress: (press) => {
        tapped.current = true;
        handoff.pressing(card);
        beforeOpen?.();
        openPage(kind, card.id, press);
      },
    },
    menuAround: (content) => (
      <RowMenuLink href={href} preview={target} entries={menu.entries}>
        {content}
      </RowMenuLink>
    ),
    accessibilityHint: "Touch and hold for actions.",
  };
};

/** VoiceOver's More on a row whose sheet holds every action of its menu. */
export const moreAction = (open: () => void): AccessibilityAction => ({
  name: "more",
  label: "More",
  run: open,
});

/** What a song row spreads for its menu: arming it as the finger goes down, and the menu itself. */
export interface SongRowMenu {
  readonly onPressIn: () => void;
  readonly menuAround: (content: ReactElement) => ReactElement;
}

/**
 * The menu of a song row, which opens no page: touch and hold shows Song actions' actions with no
 * preview, since the row's tap plays the song rather than opening a page. The `…` button still
 * opens the sheet, which is how VoiceOver reaches the actions. A row with no song has no menu.
 */
export const useSongRowMenu = (song: SheetSong | null): SongRowMenu => {
  const menu = useRowMenu(song === null ? null : { kind: "song", song });

  if (song === null) return { onPressIn: menu.arm, menuAround: (content) => content };

  return {
    onPressIn: menu.arm,
    menuAround: (content) => (
      <RowMenuLink href={pageHref("album", song.albumId)} preview={null} entries={menu.entries}>
        {content}
      </RowMenuLink>
    ),
  };
};

/**
 * A song: art, title, its artists with its download state, and its actions. The playing song's
 * title is the accent. The row's tap plays the song, so its artists show as one line of text.
 */
export function TrackRow({
  song,
  artUrl,
  subtitle,
  active,
  onPress,
}: {
  readonly song: SheetSong;
  readonly artUrl: string | null;
  /** The song's artists by default; search results say more. */
  readonly subtitle?: string;
  readonly active: boolean;
  readonly onPress: () => void;
}) {
  const line = useSongDownloadLine(song.id, song.title, subtitle ?? creditText(song), onPress);
  const menu = useSongRowMenu(song);

  return (
    <View className="px-page">
      <Row
        {...line}
        title={song.title}
        leading={{ kind: "art", url: artUrl, recyclingKey: song.id }}
        active={active}
        onPressIn={menu.onPressIn}
        menuAround={menu.menuAround}
        trailingAction={
          <RowMore label={`More, ${song.title}`} onPress={() => openSongActions(song)} />
        }
      />
    </View>
  );
}

/** An album as a row: art, title, and its artists with the year. */
export function AlbumRow({
  album,
  beforeOpen,
}: {
  readonly album: AlbumLine;
  /** Runs before the album opens, from a tap or its preview. */
  readonly beforeOpen?: () => void;
}) {
  const row = usePageRow("album", album, { kind: "album", album }, beforeOpen);

  return (
    <View className="px-page">
      <Row
        title={album.title}
        subtitle={
          album.year === null ? creditText(album) : `${creditText(album)} · ${String(album.year)}`
        }
        leading={{ kind: "art", url: album.artUrl, recyclingKey: album.id }}
        trailing={<RowChevron />}
        {...row.press}
        menuAround={row.menuAround}
        accessibilityHint={row.accessibilityHint}
        accessibilityActions={[moreAction(() => openAlbumActions(album))]}
      />
    </View>
  );
}

/** Opens Album actions for `album`. */
export const openAlbumActions = (album: Pick<AlbumCard, "id">): void => {
  router.push({ pathname: "/album/[id]/actions", params: { id: album.id } });
};

/** Opens Playlist actions (C08) for `playlist`. */
export const openPlaylistActions = (playlist: Pick<Playlist, "id">): void => {
  router.push({ pathname: "/playlist/[id]/actions", params: { id: playlist.id } });
};

/**
 * VoiceOver's actions on an artist row or tile: the artist page's More menu, the same entries its
 * menu offers. The row holds none of the artist's songs, so an action reads their top songs as it
 * runs, from the query the artist page reads, and does nothing for an artist without any.
 */
export const useArtistVoiceOver = (artist: ArtistLine): ReadonlyArray<AccessibilityAction> => {
  const music = useMusic();
  const { playNext } = usePlayerActions();
  const { playAll } = usePlayList();

  const actions = loadingActions(
    (trackIds) => artistMenu(artistOpsOf({ playNext, playAll }, trackIds)),
    async () => {
      const { topTracks } = await music.artists.get({ artistId: artist.id });

      return topTracks.map((track) => track.id);
    },
  );

  return actions.map((entry) => ({
    name: entry.key,
    label: entry.title,
    run: () => choose(entry),
  }));
};

/** An artist as a row: art, name, and what the library holds of theirs. */
export function ArtistRow({
  artist,
  subtitle,
  beforeOpen,
}: {
  readonly artist: ArtistCard;
  readonly subtitle: string;
  /** Runs before the artist opens, from a tap or its preview. */
  readonly beforeOpen?: () => void;
}) {
  const row = usePageRow("artist", artist, { kind: "artist", artist }, beforeOpen);
  const voiceOver = useArtistVoiceOver(artist);

  return (
    <View className="px-page">
      <Row
        title={artist.name}
        subtitle={subtitle}
        leading={{ kind: "art", url: artist.artUrl, recyclingKey: artist.id }}
        trailing={<RowChevron />}
        {...row.press}
        menuAround={row.menuAround}
        accessibilityHint={row.accessibilityHint}
        accessibilityActions={voiceOver}
      />
    </View>
  );
}
