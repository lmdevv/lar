import type { ArtistId, Playlist, TrackId } from "@lar-media/music-core/models";
import { canEditPlaylistItems, canManagePlaylist } from "./capabilities";
import type { DownloadRowLabel } from "./download-row";

/**
 * What a row's touch-and-hold menu and its actions sheet offer, per kind of row. A sheet and a menu
 * read the same keys and call the same operations; only what follows the operation differs (a
 * sheet confirms and closes itself, a menu has already closed).
 *
 * Which actions a kind offers, and in what order, depends only on what its row knows. What loads
 * later (a record's songs, its credits) only enables or disables an action in its place, so a menu
 * that opens before the answer shows the same items in the same places as after it.
 */

/** The SF Symbols the menus name. */
const SYMBOLS = {
  playNext: "text.line.first.and.arrowtriangle.forward",
  addToQueue: "text.line.last.and.arrowtriangle.forward",
  shuffle: "shuffle",
  addToPlaylist: "text.badge.plus",
  like: "heart",
  unlike: "heart.slash",
  goToAlbum: "square.stack",
  goToArtist: "music.microphone",
  copyLink: "link",
  audioDetails: "waveform",
  playOn: "hifispeaker",
  edit: "pencil",
  sharing: "person.2",
  delete: "trash",
  leave: "rectangle.portrait.and.arrow.right",
  download: "arrow.down.circle",
  retry: "arrow.clockwise",
  remove: "minus.circle",
  downloaded: "checkmark.circle",
} as const;

/** An SF Symbol a menu entry shows. */
type MenuSymbol = (typeof SYMBOLS)[keyof typeof SYMBOLS];

/** One entry of a row's menu: an action, or a submenu of them, such as each artist a song credits. */
export type MenuEntry =
  | {
      readonly kind: "action";
      readonly key: string;
      readonly title: string;
      readonly subtitle: string | null;
      readonly icon: MenuSymbol;
      readonly disabled: boolean;
      readonly destructive: boolean;
      /** The operation; a rejection is the failure the sheet would show. */
      readonly run: () => Promise<void> | void;
    }
  | {
      readonly kind: "submenu";
      readonly key: string;
      readonly title: string;
      readonly icon: MenuSymbol;
      readonly entries: ReadonlyArray<MenuEntry>;
    };

const action = (
  key: string,
  title: string,
  icon: MenuSymbol,
  run: () => Promise<void> | void,
  options: {
    readonly subtitle?: string | null;
    readonly disabled?: boolean;
    readonly destructive?: boolean;
  } = {},
): MenuEntry => ({
  kind: "action",
  key,
  title,
  subtitle: options.subtitle ?? null,
  icon,
  disabled: options.disabled ?? false,
  destructive: options.destructive ?? false,
  run,
});

/** One download row of a sheet, with what pressing it does; null for a row that only informs. */
export interface DownloadPress {
  readonly label: DownloadRowLabel;
  readonly press: (() => Promise<void>) | null;
}

/**
 * The menu entries of a record's download rows: one per sheet row, informing rows disabled. Keyed by
 * place, so a download that changes state while the menu is open changes its entry in place.
 */
const downloadEntries = (presses: ReadonlyArray<DownloadPress>): ReadonlyArray<MenuEntry> =>
  presses.map(({ label, press }, index) =>
    action(
      `download-${String(index)}`,
      label.title,
      SYMBOLS[label.icon],
      press ?? (() => undefined),
      {
        subtitle: label.subtitle,
        disabled: press === null,
      },
    ),
  );

/** An artist a record credits. */
interface Credit {
  readonly artistId: ArtistId;
  readonly name: string;
}

/**
 * Go to artist: the artist itself for one credit, a submenu of each for several, and disabled while
 * the credits load (null).
 */
const artistEntry = (
  credits: ReadonlyArray<Credit> | null,
  goToArtist: (artistId: ArtistId) => void,
): MenuEntry => {
  const [only, ...others] = credits ?? [];

  if (credits === null || only === undefined || others.length === 0) {
    return action(
      "goToArtist",
      "Go to artist",
      SYMBOLS.goToArtist,
      () => (only === undefined ? undefined : goToArtist(only.artistId)),
      { disabled: only === undefined },
    );
  }

  return {
    kind: "submenu",
    key: "goToArtist",
    title: "Go to artist",
    icon: SYMBOLS.goToArtist,
    entries: credits.map((credit) =>
      action(`artist-${credit.artistId}`, credit.name, SYMBOLS.goToArtist, () =>
        goToArtist(credit.artistId),
      ),
    ),
  };
};

// Songs (Song actions, A11)

/** An action of Song actions. */
export type SongActionKey =
  | "playNext"
  | "addToQueue"
  | "download"
  | "addToPlaylist"
  | "like"
  | "goToAlbum"
  | "goToArtist"
  | "copyLink"
  | "audioDetails";

/** Song actions' actions, in order: Audio details only for the song playing now. */
export const songActionKeys = (playing: boolean): ReadonlyArray<SongActionKey> => [
  "playNext",
  "addToQueue",
  "download",
  "addToPlaylist",
  "like",
  "goToAlbum",
  "goToArtist",
  "copyLink",
  ...(playing ? (["audioDetails"] as const) : []),
];

/** What Song actions knows of the song, and the operation behind each of its actions. */
export interface SongOps {
  readonly liked: boolean;
  readonly credits: ReadonlyArray<Credit>;
  /** The playing file's details, for Audio details; null when the song isn't playing. */
  readonly audio: string | null;
  readonly queue: (next: boolean) => Promise<void>;
  readonly downloads: ReadonlyArray<DownloadPress>;
  readonly addToPlaylist: () => void;
  readonly like: () => Promise<void>;
  readonly goToAlbum: () => void;
  readonly goToArtist: (artistId: ArtistId) => void;
  readonly copyLink: () => Promise<void>;
  readonly audioDetails: () => void;
}

/** The menu entries of each of Song actions' actions. */
const SONG_ENTRIES = {
  playNext: (ops) => [action("playNext", "Play next", SYMBOLS.playNext, () => ops.queue(true))],
  addToQueue: (ops) => [
    action("addToQueue", "Add to queue", SYMBOLS.addToQueue, () => ops.queue(false)),
  ],
  download: (ops) => downloadEntries(ops.downloads),
  addToPlaylist: (ops) => [
    action("addToPlaylist", "Add to playlist", SYMBOLS.addToPlaylist, ops.addToPlaylist),
  ],
  like: (ops) => [
    ops.liked
      ? action("like", "Unlike song", SYMBOLS.unlike, ops.like)
      : action("like", "Like song", SYMBOLS.like, ops.like),
  ],
  goToAlbum: (ops) => [action("goToAlbum", "Go to album", SYMBOLS.goToAlbum, ops.goToAlbum)],
  goToArtist: (ops) => [artistEntry(ops.credits, ops.goToArtist)],
  copyLink: (ops) => [action("copyLink", "Copy link", SYMBOLS.copyLink, ops.copyLink)],
  audioDetails: (ops) => [
    action("audioDetails", "Audio details", SYMBOLS.audioDetails, ops.audioDetails, {
      subtitle: ops.audio,
    }),
  ],
} satisfies {
  readonly [Key in SongActionKey]: (ops: SongOps) => ReadonlyArray<MenuEntry>;
};

/** A song row's menu: Song actions' actions, through `ops`. */
export const songMenu = (ops: SongOps): ReadonlyArray<MenuEntry> =>
  songActionKeys(ops.audio !== null).flatMap((key) => SONG_ENTRIES[key](ops));

// Albums (Album actions)

/** An action of Album actions. */
export type AlbumActionKey =
  | "download"
  | "playNext"
  | "addToQueue"
  | "playOn"
  | "goToArtist"
  | "copyLink";

/** Album actions' actions, in order. */
export const ALBUM_ACTION_KEYS: ReadonlyArray<AlbumActionKey> = [
  "download",
  "playNext",
  "addToQueue",
  "playOn",
  "goToArtist",
  "copyLink",
];

/**
 * Whether Album actions' action `key` can run: the queue and Play on need the album's songs, which
 * are null while they load and may be none, and Play on needs another device.
 */
export const albumActionReady = (
  key: AlbumActionKey,
  { songs, canPlayOn }: { readonly songs: number | null; readonly canPlayOn: boolean },
): boolean => {
  if (key === "playNext" || key === "addToQueue") return songs !== null && songs > 0;

  if (key === "playOn") return songs !== null && songs > 0 && canPlayOn;

  return true;
};

/** What Album actions knows of the album, and the operation behind each of its actions. */
export interface AlbumOps {
  /** The artists it credits; null while the album loads. */
  readonly credits: ReadonlyArray<Credit> | null;
  /** The album's songs; null while they load, which leaves the actions that need them disabled. */
  readonly trackIds: ReadonlyArray<TrackId> | null;
  /** False with no other device to play on, as the sheet dims Play on. */
  readonly canPlayOn: boolean;
  readonly downloads: ReadonlyArray<DownloadPress>;
  readonly queue: (trackIds: ReadonlyArray<TrackId>, next: boolean) => Promise<void>;
  readonly playOn: () => void;
  readonly goToArtist: (artistId: ArtistId) => void;
  readonly copyLink: () => Promise<void>;
}

const albumReady = (key: AlbumActionKey, ops: AlbumOps): boolean =>
  albumActionReady(key, { songs: ops.trackIds?.length ?? null, canPlayOn: ops.canPlayOn });

/** An album action that needs its songs: disabled while they load, and for an album without any. */
const albumQueue = (ops: AlbumOps, next: boolean): MenuEntry => {
  const { trackIds } = ops;
  const key = next ? "playNext" : "addToQueue";

  return action(
    key,
    next ? "Play next" : "Add to queue",
    SYMBOLS[key],
    () => (trackIds === null ? undefined : ops.queue(trackIds, next)),
    { disabled: !albumReady(key, ops) },
  );
};

/** The menu entries of each of Album actions' actions. */
const ALBUM_ENTRIES = {
  download: (ops) => downloadEntries(ops.downloads),
  playNext: (ops) => [albumQueue(ops, true)],
  addToQueue: (ops) => [albumQueue(ops, false)],
  playOn: (ops) => [
    action("playOn", "Play on", SYMBOLS.playOn, ops.playOn, {
      disabled: !albumReady("playOn", ops),
    }),
  ],
  goToArtist: (ops) => [artistEntry(ops.credits, ops.goToArtist)],
  copyLink: (ops) => [action("copyLink", "Copy link", SYMBOLS.copyLink, ops.copyLink)],
} satisfies {
  readonly [Key in AlbumActionKey]: (ops: AlbumOps) => ReadonlyArray<MenuEntry>;
};

/** An album row's menu: Album actions' actions, through `ops`. */
export const albumMenu = (ops: AlbumOps): ReadonlyArray<MenuEntry> =>
  ALBUM_ACTION_KEYS.flatMap((key) => ALBUM_ENTRIES[key](ops));

// Artists (the artist page's More menu)

/** An action of the artist page's More menu. */
type ArtistActionKey = "playNext" | "shuffle";

/** The artist page's More menu, in order. */
const ARTIST_ACTION_KEYS: ReadonlyArray<ArtistActionKey> = ["playNext", "shuffle"];

/** The artist's top songs, and the operation behind each action of the page's More menu. */
export interface ArtistOps {
  /** Null while they load; the actions stay disabled until there are some. */
  readonly trackIds: ReadonlyArray<TrackId> | null;
  readonly playNext: (trackIds: ReadonlyArray<TrackId>) => Promise<void> | void;
  readonly shuffle: (trackIds: ReadonlyArray<TrackId>) => void;
}

/**
 * The artist page's More menu entries, which an artist row's menu and VoiceOver actions share. The
 * page offers its menu only once some are enabled.
 */
export const artistMenu = ({ trackIds, playNext, shuffle }: ArtistOps): ReadonlyArray<MenuEntry> =>
  ARTIST_ACTION_KEYS.map((key) => {
    const ids = trackIds ?? [];
    const disabled = ids.length === 0;

    return key === "playNext"
      ? action(key, "Play next", SYMBOLS.playNext, () => playNext(ids), { disabled })
      : action(key, "Shuffle", SYMBOLS.shuffle, () => shuffle(ids), { disabled });
  });

// Playlists (Playlist actions, C08)

/** What Playlist actions knows when it decides which actions to offer. */
export interface PlaylistContext {
  readonly playlist: Playlist;
  /** The songs that play; null while the playlist loads. */
  readonly trackIds: ReadonlyArray<TrackId> | null;
  /** Whether the viewer may share with people at all (guests may not). */
  readonly canShare: boolean;
  /** Whether it is shared with the viewer by name, so there is a share to leave. */
  readonly sharedByName: boolean;
}

/** An action of Playlist actions. */
export type PlaylistActionKey =
  | "next"
  | "later"
  | "download"
  | "edit"
  | "sharing"
  | "copy"
  | "delete"
  | "leave";

/** When Playlist actions offers each action, in its order: decided by the playlist's row alone. */
const PLAYLIST_OFFERED: ReadonlyArray<
  readonly [PlaylistActionKey, (context: PlaylistContext) => boolean]
> = [
  ["next", () => true],
  ["later", () => true],
  ["download", () => true],
  ["edit", ({ playlist }) => canEditPlaylistItems(playlist.access)],
  ["sharing", ({ playlist, canShare }) => canManagePlaylist(playlist.access) && canShare],
  ["copy", () => true],
  ["delete", ({ playlist }) => canManagePlaylist(playlist.access)],
  ["leave", ({ sharedByName }) => sharedByName],
];

/** Playlist actions' actions for `context`, in order. */
export const playlistActionKeys = (context: PlaylistContext): ReadonlyArray<PlaylistActionKey> =>
  PLAYLIST_OFFERED.flatMap(([key, offered]) => (offered(context) ? [key] : []));

/**
 * Whether Playlist actions' action `key` can run: the queue needs songs that play, which are null
 * while the playlist loads and may be none.
 */
export const playlistActionReady = (key: PlaylistActionKey, context: PlaylistContext): boolean =>
  key === "next" || key === "later"
    ? context.trackIds !== null && context.trackIds.length > 0
    : true;

/** The words of each of Playlist actions' actions, but Download's, which its rows say. */
const PLAYLIST_LABELS = {
  next: () => "Play next",
  later: () => "Add to queue",
  edit: ({ playlist }) =>
    canManagePlaylist(playlist.access) ? "Edit name, description & songs" : "Edit songs",
  sharing: () => "Manage sharing",
  copy: () => "Copy link",
  delete: () => "Delete playlist",
  leave: () => "Leave playlist",
} satisfies {
  readonly [Key in Exclude<PlaylistActionKey, "download">]: (context: PlaylistContext) => string;
};

/** The words of Playlist actions' action `key` for `context`. */
export const playlistActionLabel = (
  key: Exclude<PlaylistActionKey, "download">,
  context: PlaylistContext,
): string => PLAYLIST_LABELS[key](context);

/** The page or sheet a Playlist action opens. */
export type PlaylistScreen = "edit" | "sharing" | "delete" | "leave";

/** The operation behind each of Playlist actions' actions. */
export interface PlaylistOps {
  readonly queue: (trackIds: ReadonlyArray<TrackId>, next: boolean) => Promise<void>;
  readonly downloads: ReadonlyArray<DownloadPress>;
  readonly open: (screen: PlaylistScreen) => void;
  readonly copyLink: () => Promise<void>;
}

const PLAYLIST_SYMBOLS = {
  next: SYMBOLS.playNext,
  later: SYMBOLS.addToQueue,
  edit: SYMBOLS.edit,
  sharing: SYMBOLS.sharing,
  copy: SYMBOLS.copyLink,
  delete: SYMBOLS.delete,
  leave: SYMBOLS.leave,
} as const satisfies Record<Exclude<PlaylistActionKey, "download">, MenuSymbol>;

/** What choosing each of Playlist actions' actions does, but Download's. */
const PLAYLIST_RUNS = {
  next: (ops, { trackIds }) => (trackIds === null ? undefined : ops.queue(trackIds, true)),
  later: (ops, { trackIds }) => (trackIds === null ? undefined : ops.queue(trackIds, false)),
  edit: (ops) => ops.open("edit"),
  sharing: (ops) => ops.open("sharing"),
  copy: (ops) => ops.copyLink(),
  delete: (ops) => ops.open("delete"),
  leave: (ops) => ops.open("leave"),
} satisfies {
  readonly [Key in Exclude<PlaylistActionKey, "download">]: (
    ops: PlaylistOps,
    context: PlaylistContext,
  ) => Promise<void> | void;
};

/** A playlist row's menu: Playlist actions' actions for `context`, through `ops`. */
export const playlistMenu = (
  context: PlaylistContext,
  ops: PlaylistOps,
): ReadonlyArray<MenuEntry> =>
  playlistActionKeys(context).flatMap((key): ReadonlyArray<MenuEntry> =>
    key === "download"
      ? downloadEntries(ops.downloads)
      : [
          action(
            key,
            playlistActionLabel(key, context),
            PLAYLIST_SYMBOLS[key],
            () => PLAYLIST_RUNS[key](ops, context),
            {
              disabled: !playlistActionReady(key, context),
              destructive: key === "delete" || key === "leave",
            },
          ),
        ],
  );

/**
 * The actions of a menu that needs a record's songs, for a row that holds none of them, such as
 * VoiceOver's actions on an artist row: each reads the songs with `load` as it runs, then runs the
 * entry the menu has for them, and does nothing when that entry is disabled (no songs).
 */
export const loadingActions = (
  menuFor: (trackIds: ReadonlyArray<TrackId> | null) => ReadonlyArray<MenuEntry>,
  load: () => Promise<ReadonlyArray<TrackId>>,
): ReadonlyArray<Extract<MenuEntry, { readonly kind: "action" }>> =>
  menuFor(null).flatMap((entry) =>
    entry.kind === "action"
      ? [
          {
            ...entry,
            disabled: false,
            run: async () => {
              const chosen = menuFor(await load()).find((each) => each.key === entry.key);

              if (chosen?.kind === "action" && !chosen.disabled) await chosen.run();
            },
          },
        ]
      : [],
  );

/** An entry as it can't run now: an action disabled, a submenu with each of its entries disabled. */
const disabledEntry = (entry: MenuEntry): MenuEntry =>
  entry.kind === "action"
    ? { ...entry, disabled: true }
    : { ...entry, entries: entry.entries.map(disabledEntry) };

/**
 * The entries of a menu that opened with `opened`, after a later build gave `latest`: the opened
 * items, in their places, each as `latest` has it now. An item `latest` no longer has stays,
 * disabled, and one it adds waits for the next opening, so nothing moves under the finger.
 */
export const settleEntries = (
  opened: ReadonlyArray<MenuEntry>,
  latest: ReadonlyArray<MenuEntry>,
): ReadonlyArray<MenuEntry> =>
  opened.map(
    (entry) => latest.find((candidate) => candidate.key === entry.key) ?? disabledEntry(entry),
  );
