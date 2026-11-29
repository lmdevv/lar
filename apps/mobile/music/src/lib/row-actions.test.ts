import { describe, expect, it } from "vitest";

import { asArtistId, asPlaylistId, asTrackId } from "./models";
import type { ArtistId, Playlist, PlaylistAccess, TrackId } from "./models";
import {
  albumMenu,
  artistMenu,
  playlistActionKeys,
  playlistMenu,
  songActionKeys,
  songMenu,
} from "./row-actions";
import type {
  AlbumOps,
  DownloadPress,
  MenuEntry,
  PlaylistContext,
  PlaylistOps,
  SongOps,
} from "./row-actions";

/** What the operations behind a menu were asked to do, in order. */
type Calls = Array<string>;

const MASSIVE = asArtistId("massive");

const TRICKY = asArtistId("tricky");

const TRACKS: ReadonlyArray<TrackId> = [asTrackId("t1"), asTrackId("t2")];

/** A download that is not on this phone, as the sheet's one Download row describes it. */
const notDownloaded = (calls: Calls): ReadonlyArray<DownloadPress> => [
  {
    label: { action: "download", icon: "download", title: "Download", subtitle: null },
    press: async () => {
      calls.push("download");
    },
  },
];

const songOps = (calls: Calls, overrides: Partial<SongOps> = {}): SongOps => ({
  liked: false,
  credits: [{ artistId: MASSIVE, name: "Massive Attack" }],
  audio: null,
  queue: async (next) => {
    calls.push(`queue:${String(next)}`);
  },
  downloads: notDownloaded(calls),
  addToPlaylist: () => calls.push("addToPlaylist"),
  like: async () => {
    calls.push("like");
  },
  goToAlbum: () => calls.push("goToAlbum"),
  goToArtist: (id: ArtistId) => calls.push(`goToArtist:${id}`),
  copyLink: async () => {
    calls.push("copyLink");
  },
  audioDetails: () => calls.push("audioDetails"),
  ...overrides,
});

/** The entries' titles, a submenu as its title and its entries' titles. */
const titles = (entries: ReadonlyArray<MenuEntry>): ReadonlyArray<string> =>
  entries.map((entry) =>
    entry.kind === "action" ? entry.title : `${entry.title} > ${titles(entry.entries).join(", ")}`,
  );

/** Every action entry, a submenu's in its place. */
const actionsOf = (entries: ReadonlyArray<MenuEntry>): ReadonlyArray<MenuEntry> =>
  entries.flatMap((each) => (each.kind === "action" ? [each] : actionsOf(each.entries)));

/**
 * Chooses each action entry in order, and returns what the operations were asked to do. Each
 * operation records its call before it awaits anything, so the record keeps the menu's order.
 */
const chooseEach = async (entries: ReadonlyArray<MenuEntry>, calls: Calls): Promise<Calls> => {
  await Promise.all(
    actionsOf(entries).map((each) =>
      Promise.resolve(each.kind === "action" ? each.run() : undefined),
    ),
  );

  return calls;
};

const entry = (entries: ReadonlyArray<MenuEntry>, title: string): MenuEntry => {
  const found = entries.find((candidate) => candidate.title === title);

  if (found === undefined) throw new Error(`No entry ${title}`);

  return found;
};

describe("songMenu", () => {
  it("offers Song actions' actions in its order, Audio details only while the song plays", () => {
    expect(songActionKeys(false)).toEqual([
      "playNext",
      "addToQueue",
      "download",
      "addToPlaylist",
      "like",
      "goToAlbum",
      "goToArtist",
      "copyLink",
    ]);

    expect(titles(songMenu(songOps([])))).toEqual([
      "Play next",
      "Add to queue",
      "Download",
      "Add to playlist",
      "Like song",
      "Go to album",
      "Go to artist",
      "Copy link",
    ]);

    const playing = songMenu(songOps([], { audio: "FLAC · 16-bit · 44.1 kHz" }));

    expect(entry(playing, "Audio details")).toMatchObject({
      subtitle: "FLAC · 16-bit · 44.1 kHz",
    });
  });

  it("runs each entry through the sheet's operation", async () => {
    const calls: Calls = [];

    await chooseEach(songMenu(songOps(calls, { audio: "FLAC" })), calls);

    expect(calls).toEqual([
      "queue:true",
      "queue:false",
      "download",
      "addToPlaylist",
      "like",
      "goToAlbum",
      "goToArtist:massive",
      "copyLink",
      "audioDetails",
    ]);
  });

  it("names Like from what the row holds", () => {
    expect(titles(songMenu(songOps([], { liked: true })))).toContain("Unlike song");
  });

  it("lists each artist a song credits under Go to artist", async () => {
    const calls: Calls = [];

    const menu = songMenu(
      songOps(calls, {
        credits: [
          { artistId: MASSIVE, name: "Massive Attack" },
          { artistId: TRICKY, name: "Tricky" },
        ],
      }),
    );

    const artists = entry(menu, "Go to artist");

    expect(titles([artists])).toEqual(["Go to artist > Massive Attack, Tricky"]);
    await chooseEach([artists], calls);
    expect(calls).toEqual(["goToArtist:massive", "goToArtist:tricky"]);
  });

  it("shows a download row that only informs as a disabled entry with its subtitle", () => {
    const menu = songMenu(
      songOps([], {
        downloads: [
          {
            label: {
              action: "none",
              icon: "downloaded",
              title: "Downloaded",
              subtitle: "With Blue Lines",
            },
            press: null,
          },
        ],
      }),
    );

    expect(entry(menu, "Downloaded")).toMatchObject({
      disabled: true,
      subtitle: "With Blue Lines",
    });
  });
});

const albumOps = (calls: Calls, overrides: Partial<AlbumOps> = {}): AlbumOps => ({
  credits: [{ artistId: MASSIVE, name: "Massive Attack" }],
  trackIds: TRACKS,
  canPlayOn: true,
  downloads: notDownloaded(calls),
  queue: async (trackIds, next) => {
    calls.push(`queue:${trackIds.join("+")}:${String(next)}`);
  },
  playOn: () => calls.push("playOn"),
  goToArtist: (id) => calls.push(`goToArtist:${id}`),
  copyLink: async () => {
    calls.push("copyLink");
  },
  ...overrides,
});

describe("albumMenu", () => {
  it("offers Album actions' actions, each through the sheet's operation", async () => {
    const calls: Calls = [];
    const menu = albumMenu(albumOps(calls));

    expect(titles(menu)).toEqual([
      "Download",
      "Play next",
      "Add to queue",
      "Play on",
      "Go to artist",
      "Copy link",
    ]);
    expect(await chooseEach(menu, calls)).toEqual([
      "download",
      "queue:t1+t2:true",
      "queue:t1+t2:false",
      "playOn",
      "goToArtist:massive",
      "copyLink",
    ]);
  });

  it("holds the actions that need the songs disabled while they load", () => {
    const menu = albumMenu(albumOps([], { trackIds: null, credits: null }));

    for (const title of ["Play next", "Add to queue", "Play on", "Go to artist"]) {
      expect(entry(menu, title)).toMatchObject({ disabled: true });
    }

    expect(entry(menu, "Copy link")).toMatchObject({ disabled: false });
  });

  it("holds the queue and Play on disabled for an album without songs", () => {
    const menu = albumMenu(albumOps([], { trackIds: [] }));

    for (const title of ["Play next", "Add to queue", "Play on"]) {
      expect(entry(menu, title)).toMatchObject({ disabled: true });
    }
  });

  it("disables Play on with no other device, as the sheet dims it", () => {
    expect(entry(albumMenu(albumOps([], { canPlayOn: false })), "Play on")).toMatchObject({
      disabled: true,
    });
  });
});

/** Artist operations that record what they were asked to do. */
const artistOps = (calls: Calls, trackIds: ReadonlyArray<TrackId> | null) => ({
  trackIds,
  playNext: (ids: ReadonlyArray<TrackId>) => {
    calls.push(`playNext:${ids.join("+")}`);
  },
  shuffle: (ids: ReadonlyArray<TrackId>) => {
    calls.push(`shuffle:${ids.join("+")}`);
  },
});

describe("artistMenu", () => {
  it("offers the artist page's Play next and Shuffle on their top songs", async () => {
    const calls: Calls = [];
    const menu = artistMenu(artistOps(calls, TRACKS));

    expect(titles(menu)).toEqual(["Play next", "Shuffle"]);
    expect(await chooseEach(menu, calls)).toEqual(["playNext:t1+t2", "shuffle:t1+t2"]);
  });

  it("holds both disabled while the songs load, and for an artist without any", () => {
    for (const trackIds of [null, []]) {
      expect(
        artistMenu(artistOps([], trackIds)).every(
          (each) => each.kind === "action" && each.disabled,
        ),
      ).toBe(true);
    }
  });
});

const playlistOf = (access: PlaylistAccess): Playlist => ({
  id: asPlaylistId("p1"),
  name: "Night drive",
  description: null,
  trackCount: 2,
  durationMs: 0,
  artUrls: [],
  updatedAt: 0,
  owner: null,
  visibility: "private",
  sharedWithPeople: false,
  access,
});

const contextOf = (overrides: Partial<PlaylistContext> = {}): PlaylistContext => ({
  playlist: playlistOf("owner"),
  trackIds: TRACKS,
  canShare: true,
  sharedByName: false,
  ...overrides,
});

const playlistOps = (calls: Calls): PlaylistOps => ({
  queue: async (trackIds, next) => {
    calls.push(`queue:${trackIds.join("+")}:${String(next)}`);
  },
  downloads: notDownloaded(calls),
  open: (screen) => calls.push(`open:${screen}`),
  copyLink: async () => {
    calls.push("copyLink");
  },
});

describe("playlistMenu", () => {
  it("offers an owner every action, each through the sheet's operation", async () => {
    const calls: Calls = [];
    const menu = playlistMenu(contextOf(), playlistOps(calls));

    expect(titles(menu)).toEqual([
      "Play next",
      "Add to queue",
      "Download",
      "Edit name, description & songs",
      "Manage sharing",
      "Copy link",
      "Delete playlist",
    ]);
    expect(await chooseEach(menu, calls)).toEqual([
      "queue:t1+t2:true",
      "queue:t1+t2:false",
      "download",
      "open:edit",
      "open:sharing",
      "copyLink",
      "open:delete",
    ]);
    expect(entry(menu, "Delete playlist")).toMatchObject({ destructive: true });
  });

  it("decides each action as the sheet does", () => {
    expect(playlistActionKeys(contextOf({ canShare: false }))).not.toContain("sharing");
    expect(playlistActionKeys(contextOf({ trackIds: [] }))).toEqual(
      playlistActionKeys(contextOf()),
    );
    expect(
      playlistMenu(contextOf({ trackIds: [] }), playlistOps([]))
        .filter((each) => each.kind === "action" && each.disabled)
        .map((each) => each.title),
    ).toEqual(["Play next", "Add to queue"]);
    expect(
      playlistActionKeys(contextOf({ playlist: playlistOf("collaborator"), sharedByName: true })),
    ).toEqual(["next", "later", "download", "edit", "copy", "leave"]);
    expect(
      playlistActionKeys(contextOf({ playlist: playlistOf("viewer"), sharedByName: false })),
    ).toEqual(["next", "later", "download", "copy"]);
  });

  it("names a collaborator's edit for the songs alone", () => {
    const menu = playlistMenu(contextOf({ playlist: playlistOf("collaborator") }), playlistOps([]));

    expect(titles(menu)).toContain("Edit songs");
  });
});

/** Each entry's key, a submenu's as one: what fixes an item's place in an open menu. */
const keysOf = (entries: ReadonlyArray<MenuEntry>): ReadonlyArray<string> =>
  entries.map((each) => each.key);

describe("a menu's items while its row's record loads", () => {
  const credits = [
    { artistId: MASSIVE, name: "Massive Attack" },
    { artistId: TRICKY, name: "Tricky" },
  ];

  it("are the same items in the same order for an album loading, loaded, and without songs", () => {
    const loading = keysOf(albumMenu(albumOps([], { trackIds: null, credits: null })));

    expect(keysOf(albumMenu(albumOps([], { trackIds: TRACKS, credits })))).toEqual(loading);
    expect(keysOf(albumMenu(albumOps([], { trackIds: [] })))).toEqual(loading);
  });

  it("are the same for an artist loading, loaded, and without top songs", () => {
    const loading = keysOf(artistMenu(artistOps([], null)));

    expect(keysOf(artistMenu(artistOps([], TRACKS)))).toEqual(loading);
    expect(keysOf(artistMenu(artistOps([], [])))).toEqual(loading);
  });

  it("are the same for a playlist loading, loaded, and empty, for each kind of access", () => {
    for (const access of ["owner", "collaborator", "viewer"] as const) {
      for (const sharedByName of [false, true]) {
        const context = (trackIds: ReadonlyArray<TrackId> | null) =>
          contextOf({ playlist: playlistOf(access), sharedByName, trackIds });

        const loading = keysOf(playlistMenu(context(null), playlistOps([])));

        expect(keysOf(playlistMenu(context(TRACKS), playlistOps([])))).toEqual(loading);
        expect(keysOf(playlistMenu(context([]), playlistOps([])))).toEqual(loading);
      }
    }
  });

  it("are the same for a song before and after a like", () => {
    expect(keysOf(songMenu(songOps([], { liked: true })))).toEqual(
      keysOf(songMenu(songOps([], { liked: false }))),
    );
  });
});
