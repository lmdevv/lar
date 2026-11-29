import type { AlbumCard, ArtistCard, Playlist } from "@/lib/models";
import { router } from "expo-router";
import type { ReactElement } from "react";
import { View } from "react-native";

import { useSongDownloadLine } from "@/components/downloads/song-download";
import { Row, RowChevron, RowMore } from "@/components/ui/row";
import type { AccessibilityAction } from "@/components/ui/row";
import { creditText } from "@/lib/credits";
import type { AlbumLine, PressedCards, PressedKind } from "@/lib/handoff";
import { songSheetParams } from "@/lib/song-sheet";
import type { SheetSong } from "@/lib/song-sheet";

import { useHandoff } from "./handoff";
import { openPage, pageHref } from "./open-page";
import type { Press } from "./open-page";
import { RowMenuLink, useRowMenu } from "./row-menu";
import type { MenuTarget } from "./row-menu";

/** Opens Song actions (A11) for `song`. */
export const openSongActions = (song: SheetSong): void => {
  router.push({ pathname: "/song/[id]/actions", params: songSheetParams(song) });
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
  /** Wraps the content in the menu, with a preview of the page. */
  readonly menuAround: (content: ReactElement) => ReactElement;
  /** What VoiceOver says after the label. */
  readonly accessibilityHint: string;
}

/**
 * What a control that opens the page of `kind` for `card` spreads and wraps. The finger going down
 * hands the card to the page, starts its queries, and arms the row's menu; touching and holding
 * shows the menu over a preview of the page, which draws from the same card and queries. `onOpen`
 * opens the page in its place, such as a search result that remembers the search first.
 */
export const usePageRow = <Kind extends PressedKind>(
  kind: Kind,
  card: PressedCards[Kind],
  target: MenuTarget,
  onOpen?: () => void,
): PageRow => {
  const handoff = useHandoff(kind);
  const menu = useRowMenu(target);
  const href = pageHref(kind, card.id);

  return {
    press: {
      onPressIn: () => {
        handoff.pressing(card);
        menu.arm();
      },
      onPress: (press) => {
        handoff.pressing(card);

        if (onOpen === undefined) openPage(kind, card.id, press);
        else onOpen();
      },
    },
    menuAround: (content) => (
      <RowMenuLink href={href} preview entries={menu.entries}>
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
      <RowMenuLink href={pageHref("album", song.albumId)} preview={false} entries={menu.entries}>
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
  onPress,
}: {
  readonly album: AlbumLine;
  readonly onPress?: () => void;
}) {
  const row = usePageRow("album", album, { kind: "album", album }, onPress);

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

/** An artist as a row: art, name, and what the library holds of theirs. */
export function ArtistRow({
  artist,
  subtitle,
  onPress,
}: {
  readonly artist: ArtistCard;
  readonly subtitle: string;
  readonly onPress?: () => void;
}) {
  const row = usePageRow("artist", artist, { kind: "artist", artist }, onPress);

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
      />
    </View>
  );
}
