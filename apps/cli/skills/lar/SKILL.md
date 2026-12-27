---
name: lar
description: Control a Lar server (the user's self-hosted movies, shows, music, and photos) from the terminal with the `lar` CLI. Use when asked to find, play, or track movies and shows, play music or manage playlists, likes, and the queue, upload, look through, archive, favorite, or trash photos, make and fill photo albums, manage libraries, scans, backups, accounts, users, invites, API keys, or device sign-ins, reset a password on the server host, or find out why playback stalled.
---

# Lar CLI

`lar` runs every action the Lar apps have, for people and agents. Output is JSON on stdout
by default.

## Load only the reference you need

Read the one file that covers the task, and no other. All are generated from the command list,
so they always match the CLI.

| Task                                                                                                                                                                                                                           | Read                   |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------- |
| Movies and shows (`lar movies`): home rows, titles, search, versions, people, collections, continue watching, history, your list, starting playback, imports, and metadata edits                                               | `references/movies.md` |
| Music (`lar music`): home, albums, artists, songs, search, playlists and sharing them, likes, history, your queue, lyrics, and starting playback                                                                               | `references/music.md`  |
| Photos (`lar photos`): your private vault, the timeline by month, one photo's details, the archive, the trash, favorites, and albums                                                                                           | `references/photos.md` |
| Everything else (`lar auth`, `lar admin`): sign-in, sessions, API keys, device sign-ins, your account, libraries and scans, users, roles, invites, reset links, groups, restrictions, backups, downloads, and group sessions   | `references/core.md`   |
| The media service (`lar call media.*`): playback diagnostics, the server log, restoring a backup, importing from Jellyfin or Plex, library folders on the host, metadata matches, and uploading an artist's portrait or banner | `references/media.md`  |

## Install

Skip this when `lar --version` already works.

- **On the server:** a Compose install has it in the image (`docker compose exec lar lar ...`).
  A NixOS install puts it on every user's `PATH`.
- **Node 22 or newer:** `npm install -g @lmdevv/lar`, or once with `npx @lmdevv/lar --help`.
- **No Node:** download the release binary, check it, and install it (`lar-linux-arm64` or
  `lar-darwin-arm64` likewise; `shasum -a 256 -c` on macOS):

  ```sh
  curl -fLO https://github.com/lmdevv/lar/releases/latest/download/lar-linux-x64
  curl -fLO https://github.com/lmdevv/lar/releases/latest/download/SHA256SUMS
  grep lar-linux-x64 SHA256SUMS | sha256sum -c
  mkdir -p ~/.local/bin && install -m 755 lar-linux-x64 ~/.local/bin/lar
  ```

- **Nix:** `nix run github:lmdevv/lar -- <command>`.

No install holds a credential; sign in as each reference says.

## Sign in once

- **Sign in.** `lar auth login --server <url>` prints a device code on stderr, as
  `{"event":"device_code","userCode","verificationUrl","expiresAt","approve"}` in JSON mode, then
  waits. Relay the code and URL to the user. Someone signed in elsewhere approves it at
  `verificationUrl`, or with the command in `approve`, adding `admin` to `--scopes` to let this device run `lar admin`.
  `--username <name>` signs in with the password piped on stdin or in `LAR_PASSWORD`;
  `--api-key` takes the key from stdin or `LAR_CORE_API_KEY`. The URL is the install's address
  plus `/convex`, such as `http://nas.tailnet.ts.net:8080/convex`.
- **One config.** Every command uses the one session in
  `$XDG_CONFIG_HOME/lar/sessions/<profile>.json` (mode 0600): the server's URL, the media
  server's when it is not that address without `/convex` (`--media-url`), and the session.
  `--profile <name>` or `LAR_PROFILE` picks another file; `default` otherwise. `lar auth
  logout` signs out and keeps the server.
- **Agents and CI.** Set `LAR_CORE_URL` and `LAR_CORE_API_KEY` instead of signing in, so the
  key never touches the disk. `LAR_SERVER_URL` names the media server when it is elsewhere.
- **Where sign-ins go.** Every sign-in goes through the media server's sign-in route, which
  limits sign-ins per address: 10 at once, then one every 5 seconds. Set `LAR_CORE_SIGN_IN_URL`
  when it is not on the media server. A `rate_limited` answer says how long to wait.
- **Names to words.** Each reference lists its commands with their `lar` lines. Admin
  commands are in `lar admin`, the rest of the core's in `lar auth`, movies in
  `lar movies`, music in `lar music`, and photos in `lar photos`: `core.accounts.users.list` is
  `lar admin users list`, and `movies.history.continueWatching` is
  `lar movies history continue-watching`.
  `lar call <name> --json '{...}'` runs any command by its name. IDs come from earlier results;
  never invent them.
- **Passwords never go on the command line.** An argument named like `password` comes from
  `LAR_ARG_<FIELD>` (`newPassword` is `LAR_ARG_NEW_PASSWORD`), or from stdin when it is the
  command's only one. So do `media.imports.connect`'s `credentials`, as one JSON value such as
  `{"kind":"token","token":"..."}` in `LAR_ARG_CREDENTIALS` or on stdin. A flag or `--json` that
  carries one is refused.
- **Lists come in pages.** `--limit <n>` (default 100) and `--cursor <continueCursor>` from the
  previous page, until `isDone`.
- **Reset a password on the server host.** `lar admin reset-password [<username>]` sets a new
  password and ends that person's sessions, API keys, and links; with no username it resets the
  owner. It needs the core's admin key from the host: `--env-file <path>` with
  `CONVEX_SELF_HOSTED_URL` and `CONVEX_SELF_HOSTED_ADMIN_KEY`, or `LAR_CORE_URL` and
  `LAR_CORE_ADMIN_KEY`; in the image (`docker compose exec lar lar ...`) it finds the key
  itself. The new password comes from stdin or `LAR_ARG_PASSWORD`.

```sh
printf '%s' "$PASSWORD" | lar auth login --server http://nas.tailnet.ts.net:8080/convex --username ana
lar movies titles search alien
lar movies my-list add --title-id <title-id>
lar admin users list --human
printf '%s' "$NEW" | lar admin reset-password ana
```

## Group movies and shows

Search with `lar movies titles search` and check the name, year, and kind of each match.
Use the caller’s login. Set `FIRST` and `SECOND` to the chosen title IDs in display order.

```sh
lar call movies.collections.create --json "{\"name\":\"Weekend\",\"titleIds\":[\"$FIRST\",\"$SECOND\"],\"dryRun\":true}"
```

Check the planned order and repeat with `dryRun` set to `false`. Read the returned collection
with `lar movies collections get --collection-id "$ID"`. To edit, pass its `revision` and
`collectionId` to `movies.collections.edit`. Send the complete ordered `titleIds` to replace
membership, `artworkTitleId` to pin a member’s artwork, or null to clear it. Preview bulk
edits with `dryRun`. Saving takes control of the set from its provider. A null revision means
the set is unavailable for editing. On conflict, read again and reconcile changes before saving.
`movies.collections.remove` takes the same ID and revision and leaves the titles in the library.

## Write a script

For one call, run `lar call music.library.search --json '{"query":"rain","limit":10}'`.
For several calls, use Node.js 22+ and install `@lmdevv/lar` in the script directory.
The Promise SDK is a preview until v1.x. Use one `withLar` callback per script so a key
signs in once. It also works with the CLI’s saved sign-in. Await every call inside it.

```js
import { withLar } from "@lmdevv/lar/sdk";

await withLar(async (lar) => {
  const { tracks } = await lar.music.library.search({ query: "rain", limit: 10 });
  console.log(tracks.map((track) => track.title));
});
```

Use the reference names as methods. For `media.*`, use `lar.media.run("diagnostics.sessions", {})`
without the `media.` prefix. Keep credentials in the environment.

## Commands the references do not list

- **Play in mpv or VLC.** `lar movies stream <title> [--episode-id <id>] [--version
  <name|number>] [--from <seconds|h:mm:ss>] [--max-height <lines>] [--burn-subtitle <track>]
  [--client <desktop|hdr|sdr|hevc-hdr|h264>] [--auto] [--open]` starts a title by its ID or the
  best name match (a show plays its next episode) and prints `.url`; `--open` launches mpv.
  `--version` takes a name or a number from `lar movies titles versions`. `--burn-subtitle` draws
  a track from `.subtitles` (such as `e3`) into the video, a styled ASS track with its fonts or a
  picture subtitle, so the stream transcodes. `--client` streams as another device: `hdr` (a phone
  on an HDR screen), `sdr` (the same on an SDR screen), `hevc-hdr` (plays only HEVC, on an HDR
  screen), or `h264` (a browser); a stream that must encode keeps the source's HDR10 or HLG only
  for `hdr` and `hevc-hdr`, and the encode stage of one that could not says why
  (`.transcode.stages[].insteadOf`, the HDR encode it stands in for). `--auto` streams as a player
  on Auto, which the server fits to what the playback session learned of its connection, and
  `.connection` states the fit: `limit`, what the answer was planned within in bits per second
  (the lowest quality, 480 lines at 1 Mb/s, may ask more), and `estimate`, the speed the latest
  stall's segment requests showed, an upper bound when no segment had finished.
- **Ask again as a stalled player.** `lar movies stream --stalled <url> [--from <seconds>]
  [--max-height <lines>] [--burn-subtitle <track>] [--client <...>]` takes a `.url` the command
  printed, with no title, and asks again in that playback session as a player on Auto that stood
  still on it, whether or not that stream began with `--auto`. The server lowers the session's
  limit, to 0.6 of what the stalled stream asked and 0.7 of the speed its segment requests showed,
  and answers within it; the limit never rises in the session. A stall whose latest request waited
  on the encoder, or a stream with no segment request, changes nothing. Nothing of the first
  request carries over: repeat `--max-height`, `--client`, and `--burn-subtitle`. Stop a stream you
  no longer play: `POST <origin>/api/playback/stop` with `{"token": <ticket>, "streamId":
  <.streamId>}`.
- **Upload photos and videos.** `lar photos upload <path...>` sends files, and folders with all under
  them, from this computer to the private vault of whoever is signed in, with a session or key that
  holds `photos:edit`. It prints `.uploaded`, `.had` (the vault had them), `.restored` (back from the
  trash), `.skipped` (no photo or video by name), and `.failed` with each file's `path`, `code`, and
  `message`; any failed file makes the exit code 1. Exit code 8 is most often about the server's
  photos disk, which is full or not mounted: `error.message` says so, and waiting does not help. A file
  that does not fit in the limit an admin set for the person fails alone, as `conflict`:
  `lar photos vault storage` shows the limit, and only emptying the trash or an admin makes room. Run
  the same command again to go on after a stop: nothing is sent twice. Hidden files and links are
  left out. MCP has no tool for this, since a tool cannot read the person's files.
- **Why playback stalled.** `lar diagnostics sessions [--since 2d]` lists recent playback
  sessions; `lar diagnostics playback <session-id>` prints one's timeline. For a song, pass any
  playback id of its start (`music.play.start`'s `playbackId`): the timeline joins the start's
  playbacks after a fresh ticket or a fallback, numbered `#1`, `#2` in the order they appear, with
  `"app": "music"` and each entry's `sessionId`. `lar logs [--since
  15m] [--level warn] [--grep <text>]` reads the media server's retained log (admins only) as
  one object, `{records, truncated, unavailableSince}`; `--follow` keeps printing new records,
  one JSON object per line. These are shortcuts for `media.diagnostics.sessions`,
  `media.diagnostics.playback`, and `media.diagnostics.logs`. A failed answer from the media
  server carries `requestId`: `lar logs --grep <request-id>` finds its records. When the CLI says
  the server failed while running a function, `lar logs --grep Core.call_failed` names the function,
  why it failed (`reason`), the message of an error the core threw, and the core's source line
  that threw; `--grep Core.` adds refused calls, with their `code`, slow calls, and the calls of
  callers who were not signed in, as `Core.signed_out_call` with their `outcome` and no message.
- **Why a remote tap did nothing, or a Jam drifted.** `lar diagnostics device [--device-id <id>]
  [--since 2h] [--until <time>]` prints your own devices' Connect and Jam decisions, oldest first
  (the last day by default; a shortcut for `media.diagnostics.device`): what each device did with
  a Connect request and why (applied, already handled, another tab speaks for the device, the
  device follows a Jam, or it settled without applying), how late the request reached it, a tap
  there that made pending requests moot, moves that got no answer, how it followed a Jam (blocked
  by autoplay, buffering, detached, held for a stall, left), a 30 s summary of its Jam corrections
  with median and worst drift (none while it follows in step, at most one a song for the song change),
  and lock-screen presses it ignored. `--device-id` takes an id `lar
  auth targets list` prints. Everyone reads only their own devices, an admin too. A song's
  timeline shows the decisions made while one of its playbacks was loaded, as `device` entries.

## Output and exit codes

Results print as JSON on stdout. Errors print on stderr as `{"error":{"code","message"}}`; log
records go to stderr too, one JSON object per line. A server on another minor release than the CLI
adds one last stderr line, `{"warning":{"code","message"}}`, whose code says what to update:
`update_cli` or `update_server`. It changes neither stdout nor the exit code. `--human` (or
`--format table`) prints tables and sentences instead. `lar <command> --help` shows any command's
flags, and `lar commands` lists every command with its flags, its argument JSON Schema, and what
it does: `reads`, `adds`, `edits`, or `deletes`, the most severe it can do.

| Code | Meaning                                                       | What to do                                    |
| ---- | ------------------------------------------------------------- | --------------------------------------------- |
| 0    | Success                                                       |                                               |
| 1    | Server or protocol failure, unreadable config, mpv missing    | Read `error.code` and `error.message`         |
| 2    | Usage: unknown command, missing flag, invalid argument        | Fix the command; see `lar <command> --help`   |
| 3    | Not signed in, session ended, credentials or sign-in refused  | `lar auth login`                              |
| 4    | Forbidden: missing scope or role, PIN unlock, or not the host | Use a session with the scope, or ask an admin |
| 5    | Not found (hidden titles also report this)                    | Check the ID or name; list again              |
| 6    | Conflict or stale revision                                    | Read the state again and retry                |
| 7    | Expired code, invite, or key                                  | Start over with a new one                     |
| 8    | Rate limited, media service busy, or no room for uploads      | Wait and retry; for uploads, see the message  |
| 9    | Server unreachable                                            | Check the URL; a mutation may still have run  |

`not_logged_in` names the server and `lar auth login`, also when the session ended elsewhere:
the CLI tries one refresh first.
