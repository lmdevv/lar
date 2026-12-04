import { createPlatform } from "@lar-media/sdk/promise";
import * as FakeConvex from "@lar-media/sdk/testing/fake-convex";
import { Reply } from "@lar-media/sdk/testing/fake-convex";
import { Effect } from "effect";
import type { Href } from "expo-router";
import { describe, expect, it } from "vitest";

import { asAlbumId, asArtistId, asPlaylistId, asTrackId } from "./models";
import type { TrackId } from "./models";
import { artistMenu, loadingActions } from "./row-actions";
import type { DownloadPress } from "./row-actions";
import { albumOpsOf, artistOpsOf, playlistOpsOf, songOpsOf } from "./row-ops";
import type { Departure, RowSeams } from "./row-ops";
import type { SheetSong } from "./song-sheet";

/** What the seams were asked to do, in order. */
type Calls = Array<string>;

const SONG: SheetSong = {
  id: asTrackId("t1"),
  title: "Teardrop",
  artist: "Massive Attack",
  artistId: asArtistId("massive"),
  album: "Mezzanine",
  albumId: asAlbumId("mezzanine"),
  liked: false,
};

const TRACKS: ReadonlyArray<TrackId> = [asTrackId("t1"), asTrackId("t2")];

const hrefText = (href: Href): string => JSON.stringify(href);

/** How the recording seams write a link to `pathname` for record `id`. */
const to = (pathname: string, id: string): string => JSON.stringify({ pathname, params: { id } });

/**
 * Seams that record each call by what it does: the player's queue calls, the clipboard, and the
 * router. Likes go to `setLiked`, which a test hands the real SDK.
 */
const recording = (calls: Calls, setLiked: RowSeams["setLiked"] = async () => null): RowSeams => ({
  addToQueue: async (trackIds, next) => {
    calls.push(`player.addToQueue ${trackIds.join("+")} next=${String(next)}`);
  },
  playNext: async (trackIds) => {
    calls.push(`player.playNext ${trackIds.join("+")}`);
  },
  playLater: async (trackIds) => {
    calls.push(`player.playLater ${trackIds.join("+")}`);
  },
  playAll: (trackIds, shuffle) => {
    calls.push(`player.playAll ${trackIds.join("+")} shuffle=${String(shuffle)}`);
  },
  setLiked,
  copyLink: async (kind, id) => {
    calls.push(`copyLink ${kind} ${id}`);
  },
  openAlbum: (id) => calls.push(`openAlbum ${id}`),
  openArtist: (id) => calls.push(`openArtist ${id}`),
  push: (href) => calls.push(`push ${hrefText(href)}`),
});

/** A departure that records whether an action opened over the screen or left it. */
const departure = (calls: Calls): Departure => ({
  open: (href) => calls.push(`open ${hrefText(href)}`),
  leave: (open) => {
    calls.push("leave");
    open();
  },
});

const DOWNLOADS: ReadonlyArray<DownloadPress> = [
  {
    label: { action: "download", icon: "download", title: "Download", subtitle: null },
    press: async () => undefined,
  },
];

describe("songOpsOf", () => {
  it("sends each of Song actions' operations to its own seam", async () => {
    const calls: Calls = [];

    const ops = songOpsOf(
      recording(calls),
      SONG,
      { audio: null, downloads: DOWNLOADS },
      departure(calls),
    );

    await ops.queue(true);
    await ops.queue(false);
    ops.addToPlaylist();
    ops.goToAlbum();
    ops.goToArtist(asArtistId("tricky"));
    await ops.copyLink();
    ops.audioDetails();

    expect(calls).toEqual([
      "player.addToQueue t1 next=true",
      "player.addToQueue t1 next=false",
      `open ${to("/song/[id]/add-to-playlist", "t1")}`,
      "leave",
      "openAlbum mezzanine",
      "leave",
      "openArtist tricky",
      "copyLink track t1",
      `open ${JSON.stringify("/audio")}`,
    ]);
    expect(ops.downloads).toBe(DOWNLOADS);
  });

  it("likes or unlikes the song through the core's music.likes.set", async () => {
    const sent = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fake = yield* FakeConvex.make;

          yield* fake.handle("music/likes:set", () =>
            Effect.succeed(Reply.Success({ value: null })),
          );

          const platform = createPlatform({
            url: fake.url,
            signInUrl: fake.signInUrl,
            connection: "http",
          });

          yield* Effect.addFinalizer(() => Effect.promise(() => platform.dispose()));

          const seams = recording([], (args) => platform.music.likes.set(args));
          const none = { audio: null, downloads: [] };

          yield* Effect.promise(() => songOpsOf(seams, SONG, none, departure([])).like());
          yield* Effect.promise(() =>
            songOpsOf(seams, { ...SONG, liked: true }, none, departure([])).like(),
          );

          return yield* fake.requestsTo("music/likes:set");
        }),
      ),
    );

    expect(sent.map((request) => request.args)).toEqual([
      { trackId: "t1", liked: true },
      { trackId: "t1", liked: false },
    ]);
  });
});

describe("albumOpsOf", () => {
  it("sends each of Album actions' operations to its own seam", async () => {
    const calls: Calls = [];
    const albumId = asAlbumId("mezzanine");

    const ops = albumOpsOf(
      recording(calls),
      albumId,
      { album: null, canPlayOn: true, downloads: DOWNLOADS },
      departure(calls),
    );

    await ops.queue(TRACKS, true);
    await ops.queue(TRACKS, false);
    ops.playOn();
    ops.goToArtist(asArtistId("massive"));
    await ops.copyLink();

    expect(calls).toEqual([
      "player.playNext t1+t2",
      "player.playLater t1+t2",
      `open ${to("/album/[id]/play-on", "mezzanine")}`,
      "leave",
      "openArtist massive",
      "copyLink album mezzanine",
    ]);
    expect(ops.downloads).toBe(DOWNLOADS);
  });
});

describe("playlistOpsOf", () => {
  it("sends each of Playlist actions' operations to its own seam", async () => {
    const calls: Calls = [];

    const ops = playlistOpsOf(recording(calls), asPlaylistId("p1"), DOWNLOADS, departure(calls));

    await ops.queue(TRACKS, true);
    await ops.queue(TRACKS, false);
    ops.open("edit");
    ops.open("sharing");
    ops.open("delete");
    ops.open("leave");
    await ops.copyLink();

    expect(calls).toEqual([
      "player.playNext t1+t2",
      "player.playLater t1+t2",
      "leave",
      `push ${to("/playlist/[id]/edit", "p1")}`,
      "leave",
      `push ${to("/playlist/[id]/share", "p1")}`,
      `open ${to("/playlist/[id]/delete", "p1")}`,
      `open ${to("/playlist/[id]/leave", "p1")}`,
      "copyLink playlist p1",
    ]);
    expect(ops.downloads).toBe(DOWNLOADS);
  });
});

describe("artistOpsOf", () => {
  it("plays the top songs next, or all of them shuffled", async () => {
    const calls: Calls = [];
    const ops = artistOpsOf(recording(calls), TRACKS);

    await ops.playNext(TRACKS);
    ops.shuffle(TRACKS);

    expect(calls).toEqual(["player.playNext t1+t2", "player.playAll t1+t2 shuffle=true"]);
  });
});

/** An artist row's VoiceOver actions, over recording seams, for an artist with `topTracks`. */
const actionsFor = (calls: Calls, topTracks: ReadonlyArray<TrackId>) =>
  loadingActions(
    (trackIds) => artistMenu(artistOpsOf(recording(calls), trackIds)),
    async () => {
      calls.push("load top songs");

      return topTracks;
    },
  );

describe("an artist row's VoiceOver actions", () => {
  it("offer the artist page's Play next and Shuffle, each on the songs it reads as it runs", async () => {
    const calls: Calls = [];
    const actions = actionsFor(calls, TRACKS);

    const [playNext, shuffle] = actions;

    expect(actions.map((action) => action.title)).toEqual(["Play next", "Shuffle"]);
    await playNext?.run();
    await shuffle?.run();

    expect(calls).toEqual([
      "load top songs",
      "player.playNext t1+t2",
      "load top songs",
      "player.playAll t1+t2 shuffle=true",
    ]);
  });

  it("do nothing for an artist without top songs", async () => {
    const calls: Calls = [];
    const [playNext, shuffle] = actionsFor(calls, []);

    await playNext?.run();
    await shuffle?.run();

    expect(calls).toEqual(["load top songs", "load top songs"]);
  });
});
