import { describeFailure } from "@lar-media/mobile-core/failure";
import { Link } from "expo-router";
import type { Href } from "expo-router";
import {
  createContext,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
} from "react";
import type { ReactElement, ReactNode } from "react";
import { Alert, View } from "react-native";

import { ArtistAvatar } from "@/components/ui/artist-avatar";
import { Artwork } from "@/components/ui/artwork";
import { Text } from "@/components/ui/text";
import { useAlbumDetail, useArtistDetail } from "@/lib/details";
import type { AlbumLine, ArtistLine } from "@/lib/handoff";
import type { Playlist } from "@lar-media/music-core/models";
import { albumMenu, artistMenu, playlistMenu, settleEntries, songMenu } from "@/lib/row-actions";
import type { MenuEntry } from "@/lib/row-actions";
import { artistOpsOf, playableTrackIds } from "@/lib/row-ops";
import { previewCardOf } from "@/lib/row-preview";
import type { PreviewTarget } from "@/lib/row-preview";
import { createArmedMenus } from "@/lib/armed-menus";
import type { ArmedMenus } from "@/lib/armed-menus";
import type { SheetSong } from "@/lib/song-sheet";
import { useThemeColor, useThemeLength } from "@/lib/theme-color";
import { usePlaylist } from "@/components/playlists/use-playlist";
import { can } from "@/lib/capabilities";
import { useMaybeMe } from "@/session/me";

import { FROM_MENU, useAlbumOps, usePlaylistOps, useRowSeams, useSongOps } from "./row-ops";

export type { PreviewTarget };

/** The armed row menus of the app. */
type RowMenus = ArmedMenus<MenuTarget, ReadonlyArray<MenuEntry>>;

/** What a row's touch and hold acts on. */
export type MenuTarget = { readonly kind: "song"; readonly song: SheetSong } | PreviewTarget;

const ArmedMenuContext = createContext<RowMenus | null>(null);

const useArmedMenus = (): RowMenus => {
  const menus = useContext(ArmedMenuContext);

  if (menus === null) throw new Error("Row menus need ArmedMenuProvider above them");

  return menus;
};

/** Builds the entries of the menu of `target` from its sheet's hooks and hands them on. */
function Source({ target, publish }: { readonly target: MenuTarget; readonly publish: Publish }) {
  if (target.kind === "song") return <SongSource song={target.song} publish={publish} />;

  if (target.kind === "album") return <AlbumSource album={target.album} publish={publish} />;

  if (target.kind === "artist") return <ArtistSource artist={target.artist} publish={publish} />;

  return (
    <PlaylistSource
      playlist={target.playlist}
      sharedByName={target.sharedByName}
      publish={publish}
    />
  );
}

type Publish = (entries: ReadonlyArray<MenuEntry>) => void;

/** Hands `entries` on after each render, so the open menu follows what its hooks report. */
const usePublish = (publish: Publish, entries: ReadonlyArray<MenuEntry>): null => {
  useLayoutEffect(() => publish(entries));

  return null;
};

function SongSource({ song, publish }: { readonly song: SheetSong; readonly publish: Publish }) {
  return usePublish(publish, songMenu(useSongOps(song, FROM_MENU)));
}

function AlbumSource({ album, publish }: { readonly album: AlbumLine; readonly publish: Publish }) {
  // The row's press started these queries; the menu joins them as the album page does.
  const detail = useAlbumDetail(album.id);
  const loaded = detail === undefined || detail instanceof Error ? null : detail;

  const ops = useAlbumOps(
    album.id,
    loaded === null
      ? null
      : { facts: loaded.album, trackIds: loaded.tracks.map((track) => track.id) },
    FROM_MENU,
  );

  return usePublish(publish, albumMenu(ops));
}

function ArtistSource({
  artist,
  publish,
}: {
  readonly artist: ArtistLine;
  readonly publish: Publish;
}) {
  const detail = useArtistDetail(artist.id);
  const loaded = detail === undefined || detail instanceof Error ? null : detail;

  const ops = artistOpsOf(
    useRowSeams(),
    loaded === null ? null : loaded.topTracks.map((track) => track.id),
  );

  return usePublish(publish, artistMenu(ops));
}

function PlaylistSource({
  playlist,
  sharedByName,
  publish,
}: {
  readonly playlist: Playlist;
  readonly sharedByName: boolean;
  readonly publish: Publish;
}) {
  const state = usePlaylist(playlist.id);
  const me = useMaybeMe();
  const ops = usePlaylistOps(playlist.id, FROM_MENU);

  // Until the playlist answers, the row's record decides; its songs come with the answer.
  const context = {
    playlist: state.kind === "ready" ? state.detail.playlist : playlist,
    trackIds: state.kind === "ready" ? playableTrackIds(state.detail.items) : null,
    canShare: me !== null && can(me, "share"),
    sharedByName,
  };

  return usePublish(publish, playlistMenu(context, ops));
}

/**
 * Holds the row menus of the signed-in app and runs the source of the armed one. Place it inside
 * the providers its sheets' hooks read: the player, downloads, and the platform client.
 */
export function ArmedMenuProvider({ children }: { readonly children: ReactNode }) {
  const [menus] = useState(() =>
    createArmedMenus<MenuTarget, ReadonlyArray<MenuEntry>>(settleEntries),
  );

  const arming = useSyncExternalStore(menus.subscribe, menus.arming);

  return (
    <ArmedMenuContext value={menus}>
      {children}
      {arming === null ? null : (
        <Source
          key={`${arming.row}:${String(arming.press)}`}
          target={arming.target}
          publish={(entries) => menus.publish(arming, entries)}
        />
      )}
    </ArmedMenuContext>
  );
}

/** A row's menu: arm it as the finger goes down, and draw its entries once they are built. */
export interface RowMenu {
  readonly arm: () => void;
  /** Null until the row is armed and its source answers. */
  readonly entries: ReadonlyArray<MenuEntry> | null;
}

/** The record a target names, which a row keeps its menu under. */
const recordOf = (target: MenuTarget): string => {
  if (target.kind === "song") return `song:${target.song.id}`;

  if (target.kind === "album") return `album:${target.album.id}`;

  if (target.kind === "artist") return `artist:${target.artist.id}`;

  return `playlist:${target.playlist.id}`;
};

/**
 * The menu of the row showing `target`; a row with none, such as an unplayable song, never arms.
 * A row is the view and the record it shows, so a list that reuses the view for another record
 * holds no entries built for the first.
 */
export const useRowMenu = (target: MenuTarget | null): RowMenu => {
  const menus = useArmedMenus();
  const row = `${useId()}:${target === null ? "" : recordOf(target)}`;

  const entries = useSyncExternalStore(menus.subscribe, () => menus.entriesOf(row));

  useEffect(() => () => menus.disarm(row), [menus, row]);

  return {
    arm: () => {
      if (target !== null) menus.arm(row, target);
    },
    entries,
  };
};

const failureOf = (cause: unknown): string =>
  cause instanceof Error ? describeFailure(cause) : "Something went wrong. Try again.";

/** Runs a chosen entry; its sheet would show a failure in place, so the menu shows it in an alert. */
export const choose = (entry: Extract<MenuEntry, { readonly kind: "action" }>) => {
  Promise.resolve()
    .then(entry.run)
    .catch((cause: unknown) => Alert.alert(entry.title, failureOf(cause)));
};

const element = (entry: MenuEntry): ReactElement => {
  if (entry.kind === "submenu") {
    return (
      <Link.Menu key={entry.key} title={entry.title} icon={entry.icon}>
        {entry.entries.map(element)}
      </Link.Menu>
    );
  }

  // Keyed apart: a native item keeps a subtitle that a later render leaves out.
  return (
    <Link.MenuAction
      key={entry.subtitle === null ? entry.key : `${entry.key}-subtitled`}
      icon={entry.icon}
      disabled={entry.disabled}
      destructive={entry.destructive}
      {...(entry.subtitle === null ? {} : { subtitle: entry.subtitle })}
      onPress={() => choose(entry)}
    >
      {entry.title}
    </Link.MenuAction>
  );
};

/**
 * Before a row is armed its menu holds one hidden item: a `Link` changes what it renders when a
 * menu comes or goes, which would draw the row again from scratch, and an empty menu shows a blank
 * item.
 */
const UNARMED = (
  <Link.MenuAction key="unarmed" hidden>
    {""}
  </Link.MenuAction>
);

function PreviewCard({
  target,
  width,
  height,
  background,
}: {
  readonly target: PreviewTarget;
  readonly width: number;
  readonly height: number;
  readonly background: string;
}) {
  const card = previewCardOf(target);
  const circle = card.crop === "circle";

  return (
    <View
      style={{ width, height, backgroundColor: background }}
      className="items-center justify-center gap-3 p-4"
    >
      {target.kind === "artist" ? (
        <ArtistAvatar artist={target.artist} size="xl" />
      ) : (
        <Artwork
          url={card.artUrl}
          recyclingKey={card.recyclingKey}
          className="size-ios-192 rounded-lg"
        />
      )}
      <View className={`w-full gap-0.5 ${circle ? "items-center" : ""}`}>
        <Text variant="bodyStrong" numberOfLines={1} className={circle ? "text-center" : ""}>
          {card.title}
        </Text>
        <Text
          variant="secondary"
          tone="muted"
          numberOfLines={1}
          className={circle ? "text-center" : ""}
        >
          {card.subtitle}
        </Text>
      </View>
    </View>
  );
}

/**
 * The native touch-and-hold menu around a row's content, with a compact opaque preview card when
 * `preview` is an album, artist, or playlist, and no preview when null (songs). Put it inside the
 * row's `Pressable`, which stays the button VoiceOver reads: content inside a `Link.Trigger` loses
 * its own accessibility element. The trigger takes no press of its own.
 */
export function RowMenuLink({
  href,
  preview,
  entries,
  children,
}: {
  readonly href: Href;
  readonly preview: PreviewTarget | null;
  readonly entries: ReadonlyArray<MenuEntry> | null;
  /** One view, the row's content. */
  readonly children: ReactElement;
}) {
  const surface = useThemeColor("--color-surface");
  const width = useThemeLength("--spacing-ios-224");
  const height = useThemeLength("--spacing-ios-288");

  return (
    <Link href={href} asChild>
      <Link.Trigger>{children}</Link.Trigger>
      {preview === null ? null : (
        <Link.Preview style={{ width, height, backgroundColor: surface }}>
          <PreviewCard target={preview} width={width} height={height} background={surface} />
        </Link.Preview>
      )}
      <Link.Menu>{entries === null ? UNARMED : entries.map(element)}</Link.Menu>
    </Link>
  );
}
