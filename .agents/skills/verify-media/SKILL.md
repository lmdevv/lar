---
name: verify-media
description: Run disposable Lar stacks built from this checkout and from main, each the real all-in-one Compose image on one demo library, then drive the movies, music, and account web apps in Chromium and in the Mac's WebKit, the `lar` CLI as each seeded person, and the movies and music iOS apps on a Mac simulator, to prove a change works the way a user sees it. Captures before/after screenshots and H.264 videos and publishes them to the PR description. Use to verify a web, CLI, backend, media, music, or iOS change end to end, to reproduce a user-facing bug, or to put visual evidence on a PR.
---

# Verify Lar

This skill runs the real products on one demo library, mounted read-only:

- **Lar.** `deploy/compose/compose.yaml`, which runs the all-in-one image as one `lar` container on
  one port: the account client at `/` with the core's Convex at `/convex`, the movies client at
  `/movies`, which uses the sign-in the account client keeps, and the media service, with the
  library at `/media/library` (ADR 0027). Movies' data lives in the core.
- **Music.** The image serves the music client (`/app/music`) at `/music` on the same port and
  session as movies, with its data in the core: `up` records `music_core`. An image without
  `/app/music`, `--library fixtures`, or `up --no-music` runs movies alone.

A run has two sides, each its own Compose project with one container, the image, for both products:

- `after` is built from this checkout. It is the default side for every command.
- `before` is main: `ghcr.io/lmdevv/lar:main`, the last image published from main.

Each side runs its own revision's `deploy/compose`, copied into its state folder: the checkout's for
`after`, `origin/main`'s for `before`, so a change to the deploy shape still compares before and
after. On both sides everyone is a core user who signs in once at `/`; `/movies` and `/music` use
that session, and the iOS apps sign in to the core with a username.

You drive a side through three surfaces: a browser that stays open between commands and opens pages
in any of the web apps (Chromium here, and WebKit on the Mac `darwin`), the built `lar` CLI signed
in as each seeded person, and the movies or music iOS app on a simulator on that Mac. Run every
command from the repo root. `S` is shorthand for the helper; set it in each command, since your shell
may not keep variables:

```sh
S=.agents/skills/verify-media/scripts/verify-media.sh
```

The Apple TV apps are out of scope: no command here drives one. Check a tvOS change by hand on an
Apple TV simulator with `simctl` and agent-device's `tv-remote`, and say so on the PR.

Read these when you need them:

| File | Holds |
| ---- | ----- |
| [features/README.md](./features/README.md), [features/music/README.md](./features/music/README.md) | What each feature does, how to drive it, and what proves it works. Read the feature's file before you drive it |
| [references/demo-data.md](./references/demo-data.md) | The library, the people and their passwords, and what each one sees |
| [references/ios-simulator.md](./references/ios-simulator.md) | Every `ios` command, what `ios up` does, and its traps |
| [references/app-timings.md](./references/app-timings.md) | `ios timings`: launch and open times of the iOS apps |
| [references/hardware-and-bench.md](./references/hardware-and-bench.md) | `hardware`, `hardware-matrix`, `apple-check`, `transcode-bench`, and NVIDIA |
| [references/fault-injection.md](./references/fault-injection.md) | Breaking ffmpeg, the iOS app, or the connection on purpose. Setup, never proof |
| [references/helpers.md](./references/helpers.md) | The scripts, the skill's own tests, and the browser's network |

When a change adds a feature, add it to the map and run `check-skill.mjs`, which checks the docs
([Helpers](./references/helpers.md#tests)).

## Isolation

`LAR_VERIFY_RUN` names a run and defaults to the checkout's directory name, so two worktrees get two
runs on their own. Each side of a run owns these resources and nothing else:

| Resource   | Name                                                                                    |
| ---------- | --------------------------------------------------------------------------------------- |
| Project    | `media-verify-<run>-<side>`: the container `…-lar-1`, labeled `media.verify.run=<run>` |
| Volumes    | `media-verify-<run>-<side>_lar-data`, `_lar-transcode`, and its network            |
| Images     | `media:verify-<run>`, built by `up` for the after side                                  |
| Ports      | One free loopback port chosen at `up`, Lar's, at `http://localhost:<port>` (`LAR_BASE_URL`) |
| Network    | The browser host's own network namespace where the host allows it, reached through Unix sockets in the state folder (see [Network view](./references/helpers.md#network-view)) |
| State      | `${TMPDIR:-/tmp}/media-verify/<run>/<side>/`: `side.json` with the phase, the worktree, and the processes, then ports, logs, sockets, each person's CLI config, and generated fixtures |
| Simulator  | `media-verify-<run>-<side>` on `darwin`, made by `ios up`                               |
| WebKit     | On `darwin`, started by the first `--engine webkit` page and stopped with the browser host |
| Evidence   | `captures/verify/<run>/`, gitignored and kept after `down`                              |

Never drive or touch anything not named `media-verify-*`. The owner runs a real Lar on this host:
the `lar-core-convex` container and the NixOS module's `lar-server` and `lar-proxy` units, which
hold real data. The owner's shell may also export settings for their own servers, so never run
`apps/cli/dist/lar.js` directly: `$S cli` strips those and gives each person their own
`XDG_CONFIG_HOME`. `scripts/dev-stack.sh` rewrites the `.env.local` files the owner's `pnpm dev`
reads, so this skill never calls it. Compose sees only the settings `up` writes, never a
`deploy/compose/.env` or the caller's environment.

### Host limits

This host has 31 GB of memory, no swap, and other agents at work. The helper keeps to these limits
on its own:

- **Memory.** Each side's container may use 6 GB. `LAR_VERIFY_MEMORY=8g $S up` sets another limit,
  and `0` none. `status` and `doctor` print it. A stream that dies for no reason in `$S logs` may
  have hit it: `docker inspect -f '{{.State.OOMKilled}}' <container>` says.
- **Compute slots.** The image and CLI builds, `hardware-matrix`, and `transcode-bench` wait for one
  of the slots every worktree shares and for free memory (`scripts/with-compute-slot.sh`). Run a
  heavy command of your own, such as a stack suite or a `docker build`, the same way:
  `scripts/with-compute-slot.sh -- <command>`. Inside a slot the helper takes no second one.
  `LAR_VERIFY_NO_COMPUTE_SLOT=1` skips the wait.

## Launch

Prerequisites: Docker 28 or later (image mounts), Node 24, pnpm, `pnpm install` done in this
checkout, and ffmpeg for recordings. On NixOS the helper uses the system Chromium on its own, since
Playwright's bundled one does not run there.

```sh
$S up                  # the after side: build the image from this checkout
$S up --side before    # the before side: pull ghcr.io/lmdevv/lar:main
```

`up` builds `media:verify-<run>` (or pulls `ghcr.io/lmdevv/lar:main` for `before`), mounts the demo
library read-only at `/media/library` (and the side's `fixtures` at `/media/verify-fixtures`), starts
Compose, waits up to 6 minutes (`LAR_VERIFY_HEALTH_SECONDS`) for `/api/health`
`"backend":"connected"`, runs first-run setup as Lucía (`lucia` / `password123`) with the `Movies`,
`Shows`, and `Music` libraries, waits for first scans and jobs (`core-seed.mjs wait`), and seeds the
demo people, grants, watching, playlists, and likes. On any timeout, container stop, or interrupt it
prints logs and `ip route get` diagnostics and removes what it started (leaving `failed` only if
removal itself cannot finish). A warm `up` takes 2 to 3 minutes and ends with
`ready: http://localhost:<port> in …` ([Launch details](./references/helpers.md#launch-details)).

| Flag                            | Use                                                                    |
| ------------------------------- | ---------------------------------------------------------------------- |
| `--side before`                 | Start the main side for a before/after comparison                      |
| `--image IMG`                   | Run another image, such as a release tag, instead of building          |
| `--library demo\|fixtures\|DIR` | Pick the library. A DIR holds `Movies/`, `Shows/`, and `Music/` (or pass `--no-music`) and must be readable by others (`a+rX`); the fixtures have no music |
| `--hardware none\|qsv\|vaapi`  | Set `HARDWARE_ACCELERATION`; `qsv` and `vaapi` pass the host's `/dev/dri` through with `compose.qsv.yaml` or `compose.vaapi.yaml`. Without it the side runs the default, `auto`, with no device |
| `--guest-door`                  | Set `LAR_GUEST_URL=http://guest.localhost:<port>` on the side's chosen port so `/admin/guests` can turn on guest links and internet agents on a distinct host |
| `--no-music`                    | Run movies alone, without the Music library                            |
| `--no-seed`                     | Stop after setup: only Lucía and the libraries                         |
| `--no-setup`                    | Leave fresh servers, to verify first-run setup itself                   |

`up` leaves the browser host running, holding every file descriptor `up` inherited, a `flock(1)` lock
included: take that lock with `flock -o`. `$S browser restart` starts a host that is gone.

The image holds the checkout as it was at `up`. After you change code, run `down --side after` and
`up` again. `doctor` fails when the checkout has moved on since the build. Changes only to the paths
`.dockerignore` leaves out (`.agents`, `.claude`, `docs`, `nix`) don't count, since the image
doesn't hold them.

`$S upgrade [--side S] --image IMG` updates a running side to another image, as an owner updates
Lar, and keeps its data and its open pages: the way to check what an open tab does across an update.
See [Upgrade a side](./references/helpers.md#upgrade-a-side).

## Doctor

Run `$S doctor [--side S]` first, and again whenever anything looks off. It is read-only, prints one
line per check, and exits non-zero on any `FAIL`. It checks that the side is `ready`; that its
container runs, belongs to this run, owns its port, and runs the image `up` recorded; that
`/api/health` reports the backend connected and startup deployed the image's functions; that the
browser host answers, in a network namespace of its own (an `info` line says why when it shares the
host's); that Lucía's CLI is signed in; that the after side's image matches the checkout; and that
`/music` serves the music client.

The `info` lines name the version, image, library, `HARDWARE_ACCELERATION`, and memory limit. The
`before` side often shows the same version as the checkout even when the code differs, because the
`:main` tag moves only when the Image workflow publishes. `$S logs [--side S] [N]` shows the
container's last lines; the media service logs one JSON record per line, such as
`"message":"Stream.started"` with the stream's `mode`. `$S status` lists each side's apps, whether
the side is `ready`, on its way there (`starting`), or `failed` (its `up` stopped before ready; run
`down`), its memory limit, and its simulator.

## Drive

### Browser

`$S browser [--side S] [--engine chromium|webkit] [--app movies|music|account] <command> [flags]`
sends one action to the open browser and prints the result. A failed action exits 1 with
Playwright's message. A host that doesn't answer makes it exit 124 a second after its `--timeout`,
or after 5 minutes without one (20 for `setup`). URLs are paths inside the page's app: a movies page
opens `/title/<id>` at `/movies/title/<id>`.

Each page belongs to one app, which `--app` picks when the page is created: `movies` (the default),
`music`, or `account`, the account client at `/`. A later command on the page needs no `--app`, and
one that names the other app fails. With `--app music`, `--page` defaults to `music` instead of
`main`, and with `--app account` to `account`. Commands on one page run one at a time, in the order
they arrive; commands on different pages run side by side.

Name an element with exactly one of these flags, the way the app's ARIA tree names it:

- `--role R [--name N] [--exact]` is preferred.
- `--label L`, `--text T`, or `--testid ID`.
- `--css S` is the last resort, for elements with no accessible name.

Scope with `--in role[=name]`, such as `--in main` or `--in region="Continue watching for aiko"`;
the name after `=` is matched whole, capitals included. Pick one of several matches with `--nth K`
(from 0). Without `--nth`, a locator that matches several elements fails. Names match by substring
unless you pass `--exact`: `Play` without it also matches `Play from start`.

| Command                                          | Does                                                         |
| ------------------------------------------------ | ------------------------------------------------------------ |
| `open [path]`                                    | Full page load. Prints the URL                               |
| `click [--button right]`, `hover`                | Acts on the element; `--button right` opens its context menu |
| `fill --value V`                                 | Replaces a field's value                                     |
| `select --value V`                               | Picks the option labelled V in a select                      |
| `type --value V`                                 | Types into whatever has focus, such as a PIN or the command menu |
| `press --key K` (optionally with a locator)      | Presses a key on the page or on the element                  |
| `wait <locator> [--hidden]`, `wait --url RE`     | Waits up to 30 s (`--timeout ms`)                            |
| `text`, `count`, `attr --attr A`                 | Reads the element                                            |
| `snapshot [locator] [--path F]`                  | Prints the ARIA tree, and saves it with `--path`             |
| `screenshot --path F [--full]`                   | Centres an element in the window, waits for the posters and backdrops it covers, then saves a PNG of the page or element. Fails when any of them failed to load |
| `video` (or `audio`)                             | Prints `{"playing","seconds","elements","source","size","requests"}` from the real media element |
| `wait-video` (or `wait-audio`) `--past S` or `--advance S` | Waits until the media plays past S, or S more seconds |
| `record-start --path F.mp4 [--show-actions]`     | Records the page to an H.264 MP4                             |
| `record-stop`                                    | Finishes the recording and prints its path                   |
| `url`, `pages`, `close-page`, `eval --js`        | Inspects the session, or closes a page and its recording. `pages` prints each page's name, app, address, and `webkit` for a WebKit one |
| `network`                                        | Prints `isolated` or `host` and the Chromium's pid           |
| `cast --value A` or `cast --advance S`           | Plays the scripted Chromecast's part on a page made with `--cast-fake`: `devicesAppear`, `holdConnection`, `completeConnection`, `finish`, `fail`, `disconnect`, `refetch`, or moves its position to S seconds |
| `cast-state`                                     | Prints what the scripted Chromecast loaded, fetched, and plays, as JSON |
| `restart`                                        | Restarts the host after `browser.mjs` changed, or starts one that died; signs `main` and `music` in again as Lucía, and every other page is gone |

Movies, music, and account pages take these. They act in the account client, in the page's own
browser context, so the session a movies page reads is the one they leave:

| Command                                          | Does                                                         |
| ------------------------------------------------ | ------------------------------------------------------------ |
| `sign-in [--username U --password P]`            | Signs the page in at `/`, as `lucia` by default, and waits for `/home`. A movies page then opens `/movies` |
| `setup [--movies DIR] [--shows DIR] [--music-folder DIR]` | Creates the owner at `/` and adds the libraries from Admin, Libraries |
| `invite [--invite-role member\|admin]`           | Makes an invite link in Admin, Users (`/admin`) and prints its code |
| `join --code C --username U [--password P]`      | Accepts an invite at `/invite#<code>` and makes the account  |
| `create-account --username U [--password P] [--invite-role member\|admin]` | Makes an account with a password in Admin, Users |

Each person, a kid too, is their own user, so sign in as them. A music page's `sign-in` then opens
`/music`.

`video` reads the page's media elements, not the player's buttons. `source` is `file` when the
browser plays the original file, `mse` when the HLS player feeds it, and `native-hls` when the
browser plays the HLS stream itself, as WebKit can. `requests` counts the page's `/media/direct/`
and `/media/hls/` fetches since it last loaded. The media service's log says which way it served the
stream: `$S logs | grep Stream.started` shows `"mode":"direct"`, `"audio-transcode"`, `"remux"`, or
`"transcode-software"`.

`--page NAME` (default `main`, `music`, or `account`) picks a browser context with its own sign-in.
The first command that names a new page creates it and accepts `--device "iPhone 15"`,
`--width W --height H`, `--light`/`--dark`, `--tab-of P`, or `--cast-fake` (see
[Page options](./references/helpers.md#page-options)). Only `main` and `music` are signed in by
`up`; start any new page with `sign-in`, as in `$S browser sign-in --page phone --device "iPhone 15"`.

#### WebKit

`--engine webkit` on a page's first command makes it a page of the Mac's WebKit, the engine Safari
uses, with every command above and the same side, session rules, and URLs. Without `--page`, its
pages are `main-webkit`, `music-webkit`, and `account-webkit`. `up` signs none of them in:

```sh
$S browser --engine webkit sign-in
$S browser --engine webkit open /title/<id>
$S browser --engine webkit screenshot --path captures/verify/<run>/after/title-webkit.png
```

The first WebKit page takes several seconds. It plays through macOS's own media stack, but it is
Playwright's build and not Safari itself, so check AirPlay and Safari's own autoplay rules in Safari
by hand. `--cast-fake` works in Chromium only. [WebKit](./references/helpers.md#webkit) says how it
reaches the Mac and what to do when it can't.

When you don't know an element's name, run `$S browser snapshot --in main` and read the names from
the tree.

### CLI

`$S cli [--side S] [--as mateo|aiko|sam|kids] -- <args>` runs `apps/cli/dist/lar.js`, built from
this checkout, against the side as Lucía, or as a seeded person, each with their own config.
Examples: `movies titles search --query Q`, `movies play start --title-id ID`,
`movies history continue-watching`, `music albums list`, `auth sessions current`, for admins
`admin users list`, and `movies stream <title>`, which prints a stream URL for a local player.
`$S cli -- --help` lists every command, and `$S cli -- <group> --help` a group's.

Output is JSON. Exit codes: `0` ok, `1` failed, `2` usage, `3` unauthenticated, `4` forbidden, `5`
notFound, `6` conflict, `7` expired, `8` rateLimited, `9` unavailable. A command whose arguments
nest takes `--json '<object>'`. A yes-or-no flag is `--flag` or `--no-flag`, with no value word:
pause with `--no-playing`, and play with `--playing`.

`auth login` may name a config of its own, to verify a sign-in itself (see
[A CLI sign-in of its own](./references/helpers.md#a-cli-sign-in-of-its-own)).

On the before side the CLI talks to main's server: a command that is new in the checkout fails
there.

### iOS simulator

`$S ios up [--side S] [--app movies|music]` puts the movies or music iOS app on a simulator on
`darwin`, against this side, signed in as Lucía. `$S ios describe` prints the screen's accessibility
tree, `ios tap --label L`, `ios type`, `ios swipe`, and `ios wait` act on it, `ios shot` and
`ios record` capture it, and `ios sign-in --as P` switches person. Read
[iOS simulator](./references/ios-simulator.md) before you use it: it has every command and the
traps.

## Evidence

Evidence lives in `captures/verify/<run>/`, under `before/` and `after/`, and survives `down`. Proof
standards:

- Drive the real user path: the UI, the CLI, or the simulator. Never internal setters, direct Convex
  calls, or test-only endpoints.
- Capture the action and the resulting state, not just the final screen. A recording or a screenshot
  plus an ARIA snapshot (`snapshot --path`) or an `ios describe` dump.
- Verify the side effect behind what's visible: real video or audio with `wait-video` or
  `wait-audio`, the stream's mode in `$S logs`, stored data with `$S cli -- <command>` (such as
  `$S cli -- music history list`), or files in the container with `docker exec`.
- For a change, capture the same journey on both sides, at the same size, theme, and data. The
  before side is the parent's behavior; a difference you can't explain is a finding.

### Put it on the PR

A PR that changes what a user sees ships before and after screenshots of each changed screen, at
desktop and phone size for the web, and a short video of the changed flow. A new screen has only an
after. Add each pair to the run's manifest, then publish. The manifest outlives `down`, so start
each PR with `evidence clear`, which empties it and keeps the files:

```sh
$S evidence clear
$S evidence add --label "Title page, desktop" --before captures/verify/<run>/before/title.png --after captures/verify/<run>/after/title.png
$S evidence add --label "Play a movie on a phone" --after captures/verify/<run>/after/play.mp4
$S evidence list
$S evidence publish --pr <number> --dry-run   # print the block, attach nothing
$S evidence publish --pr <number>
```

`publish` writes a `## Screenshots and video` block between `<!-- verify-media:start -->` and
`<!-- verify-media:end -->` and leaves the rest of the PR description alone. Publishing again
replaces the block. It turns every video into an H.264 MP4 under 10 MB, GitHub's limit, has `gh`
upload each file, puts each video's URL on its own line, which GitHub plays inline, and reads the
description back: it fails, naming the files, when any was not uploaded. A capture must be inside
the repo, since `gh` attaches it from there.

The repo is public, so anyone with a link can open an upload. Never capture secrets: a new API key,
a device code, or an invite link.

## Cleanup

```sh
$S down                 # both sides: simulators, Metro, forwards, browser hosts, containers, volumes, images
$S down --side before   # one side
$S prune --dry-run      # list the sides of deleted worktrees, of any run on this host; prune removes them
$S down --purge         # also remove the iOS build cache on the Mac (~/media-ios/verify-<run>, and dev-client-<hash> for this checkout)
```

`down` stops only what this run started: processes by the pid, start time, and command line it
recorded (the browser host stops its own namespace, relays, sockets, and WebKit with it), and Docker
resources by this side's Compose project label, which also finds them when the state folder is gone.
It never kills by process name. A side it can't remove whole stays `failed` with its state, so a
second `down` finishes the job. The demo library image stays for the next run. Evidence in
`captures/verify/<run>/` stays; clear it yourself when you no longer need it.

`prune` removes sides whose worktree is gone: their processes, simulators, containers, volumes,
built images, and state. A side that records no worktree is removed only when nothing of it runs and
Docker holds nothing of it; otherwise `prune` leaves it and prints the `down` command for it. Look
at `--dry-run` first.

## Gotchas

- `open` returns when the page has loaded, before the app's data arrives: a `snapshot` straight
  after it can print an empty `main`. `wait` for an element first.
- `Recently added` follows the order each side scanned its files, so Home's row and a grid's default
  order differ between two sides with the same data. Pick `Sort`, `Name` before you compare a grid,
  and expect that row to differ.
- `--show-actions` draws a pointer and step titles on the page while a recording runs, and they also
  show in screenshots taken then. Take stills outside a recording.
- A recording runs in real time, and scripted steps finish in about a second, too fast to follow.
  Pause a second or two after each step's result (`sleep 2` between commands) and before
  `record-stop`, so a reviewer sees each state. A still page holds its last frame.
- A movies page that isn't signed in is sent to `/`, the account client, to sign in. Signing out in
  `/movies` signs out the page's account client too: they share one session per browser context.
- The player hides its controls while the video plays, and the video then takes the clicks. Hover
  the player first (`hover --testid player-video`), then click a control.
- A title with progress shows `Resume <time>` and `Play from start` instead of `Play`. Progress, My
  List, and history are per person, and one recipe's playback changes what the next one sees, on the
  web and the CLI alike.
- The before side runs main's server with the CLI and dev client built from this checkout. If the
  change is in the CLI or in native iOS code, the before side shows the new client against the old
  server. Say so beside that evidence.
- Music's app scrolls inside its own panels, not the page, so `screenshot --full` captures only the
  window there. To show something below the fold, screenshot its element.
- In music, a shortcut key such as `n` or `/` types into a focused field instead. Open a page where
  focus is outside fields, such as an album, before you press it.
- In music, the queue is the person's, but whether a page plays and where in the song is that page's
  own.
