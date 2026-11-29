import { describeFailure } from "@media/mobile-core/failure";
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
import { Alert } from "react-native";

import { useAlbumDetail, useArtistDetail } from "@/lib/details";
import type { AlbumLine, ArtistLine } from "@/lib/handoff";
import type { Playlist } from "@/lib/models";
import { albumMenu, artistMenu, playlistMenu, songMenu } from "@/lib/row-actions";
import type { MenuEntry } from "@/lib/row-actions";
import { createArmedMenus } from "@/lib/armed-menus";
import type { ArmedMenus } from "@/lib/armed-menus";
import type { SheetSong } from "@/lib/song-sheet";
import { usePlaylist } from "@/components/playlists/use-playlist";
import { can } from "@/lib/capabilities";
import { usePlayerActions } from "@/player";
import { useMaybeMe } from "@/session/me";

import { usePlayList } from "./play";
import {
  artistOpsOf,
  FROM_MENU,
  playableTrackIds,
  useAlbumOps,
  usePlaylistOps,
  useSongOps,
} from "./row-ops";

/** The armed row menus of the app. */
type RowMenus = ArmedMenus<MenuTarget, ReadonlyArray<MenuEntry>>;

/** What a row's touch and hold acts on. */
export type MenuTarget =
  | { readonly kind: "song"; readonly song: SheetSong }
  | { readonly kind: "album"; readonly album: AlbumLine }
  | { readonly kind: "artist"; readonly artist: ArtistLine }
  | {
      readonly kind: "playlist";
      readonly playlist: Playlist;
      /** Whether it is shared with the viewer by name, as the Shared shelf's rows are. */
      readonly sharedByName: boolean;
    };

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
  const { playNext } = usePlayerActions();
  const { playAll } = usePlayList();

  const ops = artistOpsOf(
    { playNext, playAll },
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
    trackIds: state.kind === "ready" ? playableTrackIds(state.detail.items) : [],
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
  const [menus] = useState(createArmedMenus<MenuTarget, ReadonlyArray<MenuEntry>>);
  const arming = useSyncExternalStore(menus.subscribe, menus.arming);

  return (
    <ArmedMenuContext value={menus}>
      {children}
      {arming === null ? null : (
        <Source
          key={arming.row}
          target={arming.target}
          publish={(entries) => menus.publish(arming.row, entries)}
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
const choose = (entry: Extract<MenuEntry, { readonly kind: "action" }>) => {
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

/**
 * The native touch-and-hold menu around a row's content, with a preview of `href` when `preview`.
 * Put it inside the row's `Pressable`, which stays the button VoiceOver reads: content inside a
 * `Link.Trigger` loses its own accessibility element. The trigger takes no press of its own.
 */
export function RowMenuLink({
  href,
  preview,
  entries,
  children,
}: {
  readonly href: Href;
  readonly preview: boolean;
  readonly entries: ReadonlyArray<MenuEntry> | null;
  /** One view, the row's content. */
  readonly children: ReactElement;
}) {
  return (
    <Link href={href} asChild>
      <Link.Trigger>{children}</Link.Trigger>
      {preview ? <Link.Preview /> : null}
      <Link.Menu>{entries === null ? UNARMED : entries.map(element)}</Link.Menu>
    </Link>
  );
}
