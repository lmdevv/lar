import type { AlbumCard, ArtistCard, Playlist } from "@/lib/models";
import { router } from "expo-router";
import { View } from "react-native";

import { useSongDownloadLine } from "@/components/downloads/song-download";
import { Row, RowChevron, RowMore } from "@/components/ui/row";
import { pressedOpen } from "@/lib/app-events";
import { creditText } from "@/lib/credits";
import type { AlbumLine, PressedCards, PressedKind } from "@/lib/handoff";
import { songSheetParams } from "@/lib/song-sheet";
import type { SheetSong } from "@/lib/song-sheet";

import { useHandoff } from "./handoff";

/** Opens Song actions (A11) for `song`. */
export const openSongActions = (song: SheetSong): void => {
  router.push({ pathname: "/song/[id]/actions", params: songSheetParams(song) });
};

/** A press that opens a screen, whose touch times the open (`@/lib/app-events`). */
type Press = { readonly nativeEvent: unknown };

/**
 * Opens an album in the current tab's stack. With the `press` that asked for it, times the open
 * from its touch until the album's content is in view.
 */
export const openAlbum = (album: Pick<AlbumCard, "id">, press?: Press): void => {
  if (press !== undefined) pressedOpen("album", album.id, press);
  router.push({ pathname: "/album/[id]", params: { id: album.id } });
};

/**
 * Opens an artist in the current tab's stack. With the `press` that asked for it, times the open
 * from its touch until the artist's content is in view.
 */
export const openArtist = (artist: Pick<ArtistCard, "id">, press?: Press): void => {
  if (press !== undefined) pressedOpen("artist", artist.id, press);
  router.push({ pathname: "/artist/[id]", params: { id: artist.id } });
};

/**
 * Opens a playlist in the current tab's stack. With the `press` that asked for it, times the open
 * from its touch until the playlist's content is in view.
 */
const openPlaylist = (playlist: Pick<Playlist, "id">, press?: Press): void => {
  if (press !== undefined) pressedOpen("playlist", playlist.id, press);
  router.push({ pathname: "/playlist/[id]", params: { id: playlist.id } });
};

/** How a press opens each kind of page. */
type Opens = {
  readonly [Kind in PressedKind]: (card: Pick<PressedCards[Kind], "id">, press?: Press) => void;
};

const OPENS: Opens = { album: openAlbum, artist: openArtist, playlist: openPlaylist };

/** The press handlers of a row or card that opens a page. */
export interface OpenPress {
  /** The finger went down: hands the card to the page and starts the page's queries. */
  readonly onPressIn: () => void;
  /** Hands the card again, for a press with no touch first (VoiceOver), and opens the page. */
  readonly onPress: (press?: Press) => void;
}

/**
 * What a control that opens the page of `kind` for `card` spreads on itself. `onOpen` opens the
 * page in its place, such as a search result that remembers the search first.
 */
export const useOpenPress = <Kind extends PressedKind>(
  kind: Kind,
  card: PressedCards[Kind],
  onOpen?: () => void,
): OpenPress => {
  const handoff = useHandoff(kind);
  const open = OPENS[kind];

  return {
    onPressIn: () => handoff.pressing(card),
    onPress: (press) => {
      handoff.pressing(card);

      if (onOpen === undefined) open(card, press);
      else onOpen();
    },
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

  return (
    <View className="px-page">
      <Row
        {...line}
        title={song.title}
        leading={{ kind: "art", url: artUrl, recyclingKey: song.id }}
        active={active}
        onLongPress={() => openSongActions(song)}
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
  const press = useOpenPress("album", album, onPress);

  return (
    <View className="px-page">
      <Row
        title={album.title}
        subtitle={
          album.year === null ? creditText(album) : `${creditText(album)} · ${String(album.year)}`
        }
        leading={{ kind: "art", url: album.artUrl, recyclingKey: album.id }}
        trailing={<RowChevron />}
        {...press}
      />
    </View>
  );
}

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
  const press = useOpenPress("artist", artist, onPress);

  return (
    <View className="px-page">
      <Row
        title={artist.name}
        subtitle={subtitle}
        leading={{ kind: "art", url: artist.artUrl, recyclingKey: artist.id }}
        trailing={<RowChevron />}
        {...press}
      />
    </View>
  );
}
