#!/usr/bin/env node
// Seeds music's demo data on the core, after core-seed.mjs made the people and signed each one's
// Lar CLI in: the Music library's grants, then the playlists, sharing, and likes, each person
// through their own CLI. Fails when anyone sees other albums than the demo data.
//
//   music-core-seed.mjs --state <side dir> --cli <lar.js>
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { cliEnv, grantArgs } from "./core-seed.mjs";

/** The demo library's albums under Music. */
export const ALBUMS = 5;

// Who the Music library is shared with, past Lucía, who made it: Mateo manages it, and everyone on
// the server plays it, Sam included. The
// kid's restrictions (core-seed.mjs) hide explicit songs from them.
export const MUSIC_GRANTS = [
  { library: "Music", principal: "mateo", level: "manage" },
  { library: "Music", principal: "household", level: "view" },
];

// The demo playlists, by owner, with who each is shared with.
export const PLAYLISTS = [
  {
    owner: "lucia",
    name: "Sunday morning",
    description: "Slow ones for the weekend",
    songs: ["Bell Meditation", "Neptune", "Andromeda", "Wanderer"],
    share: [
      { with: "mateo", role: "collaborator" },
      { with: "aiko", role: "viewer" },
      { with: "sam", role: "viewer" },
    ],
  },
  {
    owner: "lucia",
    name: "Deep focus",
    description: "Only for Lucía",
    songs: ["Hoist", "Decapod", "In Awareness", "Gazing"],
    share: [],
  },
  {
    owner: "mateo",
    name: "Lossless",
    description: "Every FLAC in the library",
    songs: ["wrist watch", "toodaze", "we lift offd", "last march", "reaching", "Drifting Cargo", "Wandering Vessel"],
    share: [],
    visibility: "shared",
  },
  { owner: "aiko", name: "Waltzes", description: "Only for Aiko", songs: ["Naughty Waltz", "Impromptu"], share: [] },
];

export const LIKES = {
  lucia: ["Wanderer", "Doppelgänger", "Hoist"],
  mateo: ["Drifting Cargo"],
  aiko: ["Neptune", "Naughty Waltz"],
};

/** The people who play every demo album. */
export const LISTENERS = ["lucia", "mateo", "aiko", "sam"];

async function main() {
  const { values: flags } = parseArgs({
    strict: true,
    options: { state: { type: "string" }, cli: { type: "string" } },
  });
  const run = (handle, args) =>
    new Promise((resolve) => {
      execFile("node", [flags.cli, ...args], { encoding: "utf8", env: cliEnv(flags.state, handle) }, (error, stdout, stderr) => {
        if (!error) {
          resolve({ status: 0, stdout, stderr });
          return;
        }
        resolve({ status: typeof error.code === "number" ? error.code : 1, stdout, stderr: stderr || error.message });
      });
    });
  const media = async (handle, ...args) => {
    const result = await run(handle, args);
    if (result.status !== 0) {
      throw new Error(`${handle}: lar ${args.join(" ")} exited ${result.status}: ${result.stderr.trim()}`);
    }
    return JSON.parse(result.stdout || "null");
  };
  const json = (handle, args, value) => media(handle, ...args, "--json", JSON.stringify(value));
  const fail = (message) => {
    throw new Error(`music seed check failed: ${message}`);
  };

  const [usersPage, librariesPage, albumsPage] = await Promise.all([
    media("lucia", "admin", "users", "list", "--limit", "100"),
    media("lucia", "auth", "libraries", "list"),
    media("lucia", "music", "albums", "list", "--limit", "100"),
  ]);
  const users = new Map(usersPage.page.map((user) => [user.username, user.userId]));
  const libraries = new Map(librariesPage.page.map((library) => [library.name, library.libraryId]));

  const [, ...albumTracksPages] = await Promise.all([
    (async () => {
      for (const grant of MUSIC_GRANTS) {
        await json("lucia", ["auth", "grants", "set"], grantArgs(grant, libraries, users));
      }
    })(),
    ...albumsPage.page.map((album) => media("lucia", "music", "albums", "tracks", "--album-id", album.id, "--limit", "100")),
  ]);
  const tracks = new Map();
  for (const page of albumTracksPages) {
    for (const track of page.page) tracks.set(track.title, track.id);
  }
  const ids = (titles) =>
    titles.map((title) => tracks.get(title) ?? fail(`the library has no song "${title}"; is this the demo library?`));

  // Keep playlists in exact declaration order and each user's likes in exact order so before/after
  // UI screenshots stay deterministic while playlists and per-user likes run concurrently.
  await Promise.all([
    (async () => {
      for (const playlist of PLAYLISTS) {
        const created = await json(playlist.owner, ["music", "playlists", "create"], {
          name: playlist.name,
          description: playlist.description,
          trackIds: ids(playlist.songs),
        });
        if (created.rest.length > 0) fail(`${playlist.name} left ${created.rest.length} songs to add`);
        for (const share of playlist.share) {
          await json(playlist.owner, ["music", "playlists", "share"], {
            playlistId: created.playlistId,
            userId: users.get(share.with) ?? fail(`no user ${share.with}`),
            role: share.role,
          });
        }
        if (playlist.visibility === "shared") {
          await json(playlist.owner, ["music", "playlists", "visibility"], {
            playlistId: created.playlistId,
            visibility: "shared",
          });
        }
      }
    })(),
    ...Object.entries(LIKES).map(async ([handle, titles]) => {
      for (const trackId of ids(titles)) {
        await json(handle, ["music", "likes", "set"], { trackId, liked: true });
      }
    }),
  ]);

  const [listenerResults, sundayPage] = await Promise.all([
    Promise.all(
      LISTENERS.map(async (handle) => [handle, (await media(handle, "music", "albums", "list", "--limit", "100")).page.length]),
    ),
    media("aiko", "music", "playlists", "shared", "--limit", "100"),
  ]);
  for (const [handle, seen] of listenerResults) {
    if (seen !== ALBUMS) fail(`${handle} sees ${seen} albums, not ${ALBUMS}`);
  }
  const sunday = sundayPage.page.map((playlist) => playlist.name);
  if (!sunday.includes("Sunday morning")) fail(`Aiko's shared playlists are ${sunday.join(", ")}`);

  console.log(
    `seeded music on the core: the Music library for everyone (Mateo manages), ${PLAYLISTS.length} playlists, and ${Object.values(LIKES).flat().length} likes`,
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
