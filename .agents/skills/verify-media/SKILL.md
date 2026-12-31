---
name: verify-media
description: Run disposable Lar stacks built from this checkout and from main, each Lar's all-in-one image (the real Compose install: the account client, the core's Convex backend with movies and music in it, the media service, the scanner, ffmpeg, and real video and audio, on one port) on one demo library, then drive the movies, music, and photos web apps in one Chromium, the `lar` CLI as each seeded person, and the movies, music, and photos iOS apps on a Mac simulator to prove a change works the way a user sees it. Captures before/after screenshots and H.264 videos and publishes them to the PR description. Use to verify a web, CLI, backend, media, music, or iOS change end to end, to reproduce a user-facing bug, or to put visual evidence on a PR.
---

# Verify Lar

This skill runs the real products on one demo library, mounted read-only:

- **Lar.** `deploy/compose/compose.yaml`, which runs the all-in-one image as one `lar`
  container on one port: the account client at `/` with the core's Convex at `/convex`, the
  movies client at `/movies`, which uses the sign-in the account client keeps, and the media
  service, with the library at `/media/library` (ADR 0027). Movies' data lives in the core.
- **Music.** The image serves the music client (`/app/music`) at `/music` on the same port and
  session as movies, with its data in the core: `up` records `music_core`. An image without
  `/app/music`, `--library fixtures`, or `up --no-music` runs movies alone.
- **Photos.** The image serves the photos client (`/app/photos`) at `/photos` on the same port and
  session. The demo library holds no photos, so it shows its empty state.

A run has two sides, each its own Compose project with one container, the image, for both
products:

- `after` is built from this checkout. It is the default side for every command.
- `before` is main: `ghcr.io/lmdevv/lar:main`, the last image published from main.

Each side runs its own revision's `deploy/compose`, copied into its state folder: the checkout's
for `after`, `origin/main`'s for `before`, so a change to the deploy shape still compares before
and after. On both sides everyone is a core user who signs in once at `/`; `/movies`,
`/music`, and `/photos` use that session, and the iOS apps sign in to the core with a username.

You drive a side through three surfaces: a Chromium that stays open between commands and opens
pages in either app, the built `lar` CLI signed in as each seeded person, and the movies, music, or
photos iOS app on a simulator on the Mac `darwin`. Run every command from the repo root. `S` is
shorthand for the helper:

```sh
S=.agents/skills/verify-media/scripts/verify-media.sh
```

Your shell may not keep variables between tool calls. Spell out the full path, or set `S` in the
same command.

## Isolation

`LAR_VERIFY_RUN` names a run and defaults to the checkout's directory name, so two worktrees get
two runs on their own. Each side of a run owns these resources and nothing else:

| Resource   | Name                                                                                    |
| ---------- | --------------------------------------------------------------------------------------- |
| Project    | `media-verify-<run>-<side>`: the container `…-lar-1`, labeled `media.verify.run=<run>` |
| Volumes    | `media-verify-<run>-<side>_lar-data`, `_lar-transcode`, and its network            |
| Images     | `media:verify-<run>`, built by `up` for the after side                                  |
| Ports      | One free loopback port chosen at `up`, Lar's, at `http://localhost:<port>` (`LAR_BASE_URL`) |
| Network    | The browser host's own network namespace where the host allows it, reached through Unix sockets in the state folder (see [Network view](#network-view)) |
| State      | `${TMPDIR:-/tmp}/media-verify/<run>/<side>/`: ports, pids, logs, sockets, each person's CLI config, and generated fixtures |
| Simulator  | `media-verify-<run>-<side>` on `darwin`, made by `ios up`                               |
| Evidence   | `captures/verify/<run>/`, gitignored and kept after `down`                              |

Never drive or touch anything not named `media-verify-*`. The owner runs a real Lar on this host:
the `lar-core-convex` container and the NixOS module's `lar-server` and `lar-proxy` units,
which hold real data. The owner's shell may also export settings for their own servers, so never run
`apps/cli/dist/lar.js` directly: `$S cli` strips those and gives each person their own
`XDG_CONFIG_HOME`. `scripts/dev-stack.sh` rewrites the `.env.local` files the owner's `pnpm dev`
reads, so this skill never calls it. Compose sees only the settings `up` writes, never a `deploy/compose/.env`
or the caller's environment.

### Network view

Chromium cancels every request still waiting for a connection, to any address including
`localhost`, whenever any interface on its host gains or loses an address. Each Docker container
that starts or stops on a bridge network does that, so another agent's `up`, `down`, or test
container fails requests in a browser on the host with `net::ERR_NETWORK_CHANGED`: a module, a
poster, or data goes missing from the page.

Where the host allows it, the browser host therefore runs in a private user and network namespace
(`scripts/private-network.sh` at the repo root), with the same Chromium, Node, fonts, ffmpeg, and
files. Its loopback has only these, relayed over Unix sockets in the state folder:

- The side's Lar port, at the same number, so every URL and origin stays
  `http://localhost:<port>` for the browser and the CLI alike, and for the apps through the iOS
  forwards.
- An HTTPS proxy to the internet on the host, for the Cast SDK, TMDB images, and trailers.
  Chromium sends loopback addresses straight to the relays, never through it.

`$S browser` and `core-seed.mjs` reach the host through `browser.sock` in the state folder. Every
command fails, naming the requests, when Chromium cancelled any with `net::ERR_NETWORK_CHANGED`
since the page's last command: open the page again before you trust it. In the namespace that
should never happen.

The namespace needs Linux with unprivileged user namespaces, util-linux's `unshare`, and
iproute2's `ip`. Some hosts lack one, such as macOS, or Ubuntu 24.04, whose AppArmor policy
blocks unprivileged user namespaces by default. `LAR_VERIFY_BROWSER_NETWORK`, read at `up` and
`browser restart`, picks what happens:

| Value            | Browser network                                                              |
| ---------------- | ---------------------------------------------------------------------------- |
| `auto` (default) | The namespace when a quick check can make one; otherwise the host network    |
| `isolated`       | The namespace, or the browser host stops and says why                        |
| `host`           | The host network                                                             |

On the host network, `up` and `doctor` print why, and Docker network changes elsewhere on the
host can fail the browser's requests; the command that saw them fails rather than hide it.

## Launch

Prerequisites: Docker 28 or later (image mounts), Node 24, pnpm, `pnpm install` done in this
checkout, and ffmpeg for recordings. On NixOS the helper uses the system Chromium on its own,
since Playwright's bundled one does not run there. The browser gets its own network namespace
where the host allows it (see [Network view](#network-view)).

```sh
$S up                  # the after side: build the image from this checkout
$S up --side before    # the before side: pull ghcr.io/lmdevv/lar:main
```

`up` does these steps in order and prints how long each took:

1. It builds `media:verify-<run>` from `deploy/image/Dockerfile`, or pulls the main image for
   `before`. A warm Docker cache builds in seconds; a cold one takes several minutes.
2. It mounts the library read-only at `/media/library`. The default is the demo library image
   named in `deploy/demo-library/image` (see [Demo data](#demo-data)), through
   `deploy/compose/compose.demo.yaml`; `up` pulls it once per machine. The side's `fixtures`
   folder, where the hardware matrix generates media, mounts read-only at
   `/media/verify-fixtures`.
3. It starts the Compose project and waits until `/api/health` reports `"backend":"connected"`,
   which needs Convex, the deployed functions, and the media service. Each check gives up after
   10 seconds, and the wait after 6 minutes (`LAR_VERIFY_HEALTH_SECONDS`). When it runs out, or
   the container stops while starting, `up` prints the container's last log lines, whether the
   URL ever answered, and the container's `ip route get` line, removes the side, and exits 1. A
   route through `tailscale0` or another VPN means the host can't reach that Docker network.
4. It starts the browser host, in its own network namespace where it can, and runs first-run setup
   through the account client, as an owner does. The owner is Lucía, the core user `lucia` with
   password `password123`: the owner account at `/`, then the `Movies` library at
   `/media/library/Movies` and the `Shows` library at `/media/library/Shows` from its Admin,
   Libraries, each of kind Movies, and with music the `Music` library at `/media/library/Music`,
   of kind Music. Each queues its first scan.
5. It signs Lucía's CLI in with her password (`lar auth login --username lucia`) and waits
   until the movies libraries are really done: every library scanned and no scan, metadata, or
   scrub-thumbnail job pending or running. The wait reads the media service's `CoreJobs.claimed`
   and `CoreJobs.job_ended` log records (`core-seed.mjs wait`); afterwards
   `$S cli -- admin jobs list` lists the same jobs.
6. It seeds the demo people: in movies, the people, the kid, library access, and watching
   (`core-seed.mjs seed`); in music, the Music library's
   grants, playlists, likes, and sharing (`music-core-seed.mjs`). Each seed checks that each
   person sees what the demo data says.

Each later step has its own limit too: 21 minutes for first-run setup, a minute for each CLI
sign-in and check, 2 minutes for signing the music page in, 15 minutes for the library wait, and
15 minutes for each seed. A step that runs out fails `up` the same way, naming the step, and so
does a browser host that doesn't start in 20 seconds. A step that ignores the stop is killed 5
seconds later. On the way out, each Docker call gets 15 seconds and `compose down` 60, so a
stalled Docker daemon can't hold up the removal; a removal that can't finish says so.

The side is ready only after a line like this prints, and `$S status` then says `ready` for it:

```text
ready: http://localhost:40773 in 150s (run verify-media, side after, project media-verify-verify-media-after, image media:verify-verify-media, music http://localhost:40773/music, library ghcr.io/lmdevv/media-demo-library:v2@sha256:…, evidence …)
```

A warm `up` takes two to three minutes: under 30 seconds to rebuild the image after a small
change, about 20 to start the stack, 60 to 90 for setup and the first scans with their scrub
thumbnails, and 30 to seed. Both sides at once take a little longer each, since they share
the CPU.

| Flag                            | Use                                                                    |
| ------------------------------- | ---------------------------------------------------------------------- |
| `--side before`                 | Start the main side for a before/after comparison                      |
| `--image IMG`                   | Run another image, such as a release tag, instead of building          |
| `--library demo\|fixtures\|DIR` | Pick the library. A DIR holds `Movies/`, `Shows/`, and `Music/` (or pass `--no-music`) and must be readable by others (`a+rX`); the fixtures have no music |
| `--hardware none\|qsv\|vaapi`  | Set `HARDWARE_ACCELERATION`; `qsv` and `vaapi` pass the host's `/dev/dri` through with `compose.qsv.yaml` or `compose.vaapi.yaml`. Without it the side runs the default, `auto`, with no device |
| `--no-music`                    | Run movies alone, without the Music library                            |
| `--no-seed`                     | Stop after setup: only Lucía and the libraries                         |
| `--no-setup`                    | Leave fresh servers, to verify first-run setup itself                   |

`up` leaves the browser host running in the background, in a session of its own where `setsid(1)`
exists, so a harness that stops a finished command's process group leaves it running. It keeps
every file descriptor `up` inherited. Under `flock(1)`, that is the lock, held until `down`: take
it with `flock -o`, which closes it for the command, or run `$S browser restart` outside the lock
after `up`. When the host is gone anyway (`doctor` fails `browser host answers`),
`$S browser restart` starts it again on the running stack.

The image holds the checkout as it was at `up`. After you change code, run `down --side after`
and `up` again. `doctor` fails when the checkout has moved on since the build. Changes only to
the paths `.dockerignore` leaves out (`.agents`, `.claude`, `docs`, `nix`) don't count, since the
image doesn't hold them.

### Upgrade

`$S upgrade [--side S] --image IMG` updates a running side to another image, as an owner updates
Lar: Compose recreates the side's one container from IMG on the same volumes and port, then
`upgrade` waits until `/api/health` reports the backend connected. People, libraries, and CLI
sessions stay, and the browser host keeps each page open on the build it loaded, so this is how
to check what an open tab does across an update. A side that doesn't come back stays as it is,
for `logs`, then `down`.

- **Images.** Build each with plain `docker build -f deploy/image/Dockerfile -t <name> .` from
  the checkout it should hold, without the `media.verify.run` label: `down` deletes every image
  with that label, under every tag. Start with `up --image <first>`, and remove both images
  yourself when you're done.
- **Another release.** In a second worktree, `scripts/set-release.sh 0.99.0` stamps every
  manifest with that version, so the image built there reports it.

### Demo data

Every side starts from the same data, so evidence from any machine looks alike and shows nothing
personal or unlicensed.

- **Library.** `ghcr.io/lmdevv/media-demo-library:v2`, pinned by digest in
  `deploy/demo-library/image`, holds seven movies (Big Buck Bunny, Elephants Dream, Sintel, Tears
  of Steel, Cosmos Laundromat, the four-version `[movies] Feature Test`, and Sol Levante in real
  HDR10, as 4K HEVC and 1080p AV1), two shows (Caminandes, 3 episodes, and Pioneer One, 6), and
  five Creative Commons albums under `Music` (28 songs, two of them FLAC EPs), about 8.3 GB with
  their `CREDITS.md` files. It's a data-only image that every side mounts read-only, so Docker
  keeps one copy per machine. A published version never changes; `scripts/build-demo-library.sh`
  builds it from the published movies, HDR, and music demo images, and the Demo library workflow
  publishes the version in `deploy/demo-library/image`. When the pull fails, check Docker and
  access to `ghcr.io`, then retry. [docs/demo-library.md](../../../docs/demo-library.md) has the
  details.
- **People.** One set of people for both products, with the password `password123`. Each is a
  core user named by their username, and a kid is their own user:

  | Who   | Core user | Role                  | CLI                    |
  | ----- | --------- | --------------------- | ---------------------- |
  | Lucía | `lucia`   | owner                 | `$S cli --`            |
  | Mateo | `mateo`   | admin                 | `$S cli --as mateo --` |
  | Aiko  | `aiko`    | member                | `$S cli --as aiko --`  |
  | Sam   | `sam`     | member                | `$S cli --as sam --`   |
  | Kid   | `kids`    | member, limited to PG | `$S cli --as kids --`  |

  Mateo, Aiko, and Sam joined from invite links that Lucía made in the account client's Admin,
  Users (`/admin`), and Lucía made the kid's account there with a password.
- **Ratings.** The films ship unrated, and a limited person hides unrated titles, so
  Lucía rated them: Big Buck Bunny `G`, Caminandes `TV-Y`, Cosmos Laundromat `PG`, Elephants Dream, Sintel,
  Sol Levante, and Tears of Steel `PG-13`, and Pioneer One `TV-14`. The Feature Test stays `NR`.
- **Access.**
  - A core library is private to whoever made it until it is shared, admins
    included. Lucía made both. `Movies` is shared with Mateo (manages), Aiko, and `kids` (view);
    `Shows` with Mateo (manages) and everyone on the server (view). `kids` is limited to a
    minimum viewer age of 7 (PG) with unrated titles hidden, and is listed on shared devices, so
    a shared browser's picker at `/` shows its tile.
  - Lucía, Mateo, and Aiko see all 9 titles. Sam sees only Caminandes and Pioneer One: a movie's
    page reads `This title isn't here`, and the CLI's `titles get` fails.
  - The kid (`kids`) sees Big Buck Bunny, Caminandes, and Cosmos Laundromat.
- **Watching.** Aiko stopped Elephants Dream halfway and watched Pioneer One episodes 1 and 2, so
  her `Continue watching for aiko` row shows `Pioneer One · S1:E3` (next: Alone in the Night) and
  `Elephants Dream` (50% watched). Her My List holds Sintel, Tears of Steel, and Caminandes;
  Mateo's holds Cosmos Laundromat.
- **Keys.** `up` hands Compose only the settings it writes, so a side has no OMDb key and reaches
  TMDB with the built-in key, through the internet. Scans add TMDB's details to the demo titles'
  own: Elephants Dream gains a `TMDB 5.8` score, a `Trailer` button, its writers, and cast photos.
  A TMDB search in Fix match finds real titles, and a metadata refresh succeeds.
- **Music.** Setup adds a `Music` library over `/media/library/Music` from the account client's
  Admin, Libraries, and `music-core-seed.mjs` shares it with Mateo (manages) and everyone on the
  server (view), so everyone plays it, then makes these playlists, sharing, and likes through each
  person's Lar CLI. The kid's restrictions hide explicit songs.
  - Lucía's `Sunday morning` (4 songs) is shared with Mateo as a collaborator, and with Aiko and
    Sam as viewers.
  - Lucía's `Deep focus` (4 songs) and Aiko's `Waltzes` (2 songs) are private.
  - Mateo's `Lossless` (the 7 FLAC songs) is shared by link.
  - Lucía likes `Wanderer`, `Doppelgänger`, and `Hoist`. Mateo likes `Drifting Cargo`. Aiko likes
    `Neptune` and `Naughty Waltz`.

Sign a movies page in as anyone with `$S browser sign-in --page aiko --username aiko` (at `/`,
then `/movies`), and a music page with `$S browser sign-in --app
music --page aiko-music --username aiko`. `--library fixtures` generates the stack tests' short
fixture titles instead (`Big Buck Fixture`, `Fixture Show`), with no music. It needs no download,
but the seeds need the demo titles and songs, so pair it with `--no-seed`.

## Doctor

Run `$S doctor [--side S]` first, and again whenever anything looks off. It is read-only, prints
one line per check, and exits non-zero on any `FAIL`:

- The container runs, belongs to this run, and owns its port.
- `/api/health` reports the backend connected.
- The media service runs the image that `up` recorded.
- Init deployed this image's functions: `/data/core/version` matches the image's version and
  functions hash.
- The browser host answers.
- The browser has its own network namespace: its Chromium's `/proc/<pid>/ns/net` differs from
  the helper's. When the browser shares the host network instead, an `info` line says why.
- Lucía's CLI is signed in as `lucia` on the core (`auth sessions current`).
- For the after side, the image matches the checkout.
- With music, `/music` serves the music client.

The `info` lines name the version, the image, the library, `HARDWARE_ACCELERATION` with the
encoder `/api/health` reports, and music's address. The
`before` side often shows the same version as the checkout even when the code differs, because
the `:main` tag moves only when the Image workflow publishes. `$S logs [--side S] [N]` shows the
container's last lines; the media service logs one JSON record per line, such as
`"message":"Stream.started"` with the stream's `mode`. `$S status` lists each side's apps, whether
the side is `ready`, still `starting`, or `failed` (its `up` stopped before ready; run `down`),
and its simulator.

When `up` failed partway, or `doctor` reports a run you don't recognize, run `$S down` and start
again.

## Drive

### Browser

`$S browser [--side S] [--app movies|music|photos|account] <command> [flags]` sends one action to the
open Chromium and prints the result. A failed action exits 1 with Playwright's message. A host
that doesn't answer makes it exit 124 a second after its `--timeout`, or after 5 minutes without
one (20 for `setup`). URLs are
paths inside the page's app: a movies page opens `/title/<id>` at `/movies/title/<id>`.

Each page belongs to one app, which `--app` picks when the page is created: `movies` (the default),
`music`, `photos`, or `account`, the account client at `/`. A later command on the page needs no `--app`. With `--app music`, `--page` defaults to
`music` instead of `main`, and with `--app photos` or `--app account` to that name; `up` signs `music` in as Lucía. A command that names a page with the
other app fails, so give each app's pages their own names.

Name an element with exactly one of these flags, the way the app's ARIA tree names it:

- `--role R [--name N] [--exact]` is preferred.
- `--label L`, `--text T`, or `--testid ID`.
- `--css S` is the last resort, for elements with no accessible name.

Scope with `--in role[=name]`, such as `--in main` or `--in region="Continue watching for aiko"`;
the name after `=` is matched whole, capitals included.
Pick one of several matches with `--nth K` (from 0). Without `--nth`, a locator that matches
several elements fails. Names match by substring unless you pass `--exact`: `Play` without it also
matches `Play from start`.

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
| `url`, `pages`, `close-page`, `eval --js`        | Inspects the session, or closes a page and its recording     |
| `network`                                        | Prints `isolated` or `host` and the Chromium's pid           |
| `cast --value A` or `cast --advance S`           | Plays the scripted Chromecast's part on a page made with `--cast-fake`: `devicesAppear`, `holdConnection`, `completeConnection`, `finish`, `fail`, `disconnect`, `refetch`, or moves its position to S seconds |
| `cast-state`                                     | Prints what the scripted Chromecast loaded, fetched, and plays, as JSON |
| `restart`                                        | Restarts the host after `browser.mjs` changed, or starts one that died; signs `main` and `music` in again as Lucía, and every other page is gone |

Movies, music, and account pages take these. They act in the account client, in the page's own browser context, so the session a movies page
reads is the one they leave:

| Command                                          | Does                                                         |
| ------------------------------------------------ | ------------------------------------------------------------ |
| `sign-in [--username U --password P]`            | Signs the page in at `/`, as `lucia` by default, and waits for `/home`. A movies page then opens `/movies` |
| `setup [--movies DIR] [--shows DIR] [--music-folder DIR]` | Creates the owner at `/` and adds the libraries from Admin, Libraries |
| `invite [--invite-role member\|admin]`           | Makes an invite link in Admin, Users (`/admin`) and prints its code |
| `join --code C --username U [--password P]`      | Accepts an invite at `/invite#<code>` and makes the account  |
| `create-account --username U [--password P] [--invite-role member\|admin]` | Makes an account with a password in Admin, Users |

Each person, a kid too, is their own user, so sign in as them. A music page's `sign-in` then
opens `/music`.

`video` reads the page's media elements, not the player's buttons. `source` is `file` when the
browser plays the original file and `mse` when the HLS player feeds it, and `requests` counts the
page's `/media/direct/` and `/media/hls/` fetches since it last loaded. The media service's log
says which way it served the stream: `$S logs | grep Stream.started` shows `"mode":"direct"`,
`"audio-transcode"`, `"remux"`, or `"transcode-software"`.

`--page NAME` (default `main`, or `music` with `--app music`) picks a browser context, which the
app sees as its own device with its own sign-in. The first command that names a new page creates
it. On that first command, `--device "iPhone 15"` (any Playwright device name) makes it a phone,
and `--width W --height H` sets the window. `--cast-fake` puts the scripted Chromecast the
Playwright suites cast to (`apps/web/movies/e2e/playback/cast-fake.ts`), named `Living Room TV`, in
the new page in place of Google's Cast SDK; `cast` and `cast-state` drive and read it. `--tab-of P`
instead makes it another tab of page P: the same app, context, size, and sign-in, as in `$S browser open / --page aiko-2 --tab-of aiko`, to
check what a second tab sees. `close-page` on a tab closes that tab alone. Each app follows the system theme: a movies page is
dark unless `--light`, and a music page is light unless `--dark`, as each app defaults. Only
`main` (Lucía) and `music` are signed in by `up`, so start a new page with `sign-in`, as in
`$S browser sign-in --page phone --device "iPhone 15"` or `$S browser sign-in --app music --page music-phone --device "iPhone 15" --dark`.

When you don't know an element's name, run `$S browser snapshot --in main` and read the names
from the tree.

### CLI

`$S cli [--side S] [--as mateo|aiko|sam|kids] -- <args>` runs `apps/cli/dist/lar.js` against the
side as Lucía, or as a seeded person, each signed in with their password and their own config. `up`
builds it from this checkout for the after side. Each signed in to the core with `lar auth login
--username <user>`. The commands are `movies titles list`, `movies titles search --query Q`,
`movies play start --title-id ID`, `movies my-list list`, `movies history continue-watching`,
`auth sessions current`, and for admins `admin users list`, and `movies stream <title>` to get a
stream URL for a local player. A command typed without its group, such as `titles list`, exits 2
and names the command to use. A command whose arguments nest takes `--json
'<object>'`. A yes-or-no flag is `--flag` or `--no-flag`: pause with `--no-playing`, and play with
`--playing`. Value words after a yes-or-no flag are usage errors. Output is JSON. Exit codes: `0` ok, `1` failed, `2` usage, `3`
unauthenticated, `4` forbidden, `5` notFound, `6` conflict, `7` expired, `8` rateLimited, `9`
unavailable. `$S cli -- --help` lists every command, and `$S cli -- <group> --help` a group's.

`auth login` may name a config of its own, to verify a sign-in itself:
`$S cli --as probe -- auth login --server http://localhost:<port>/convex` prints a device code to
approve at `/device`, and `--api-key` or `--username U` reads the key or password from stdin.
After `up --no-setup` and the owner step, the same command without `--as` signs Lucía's CLI in.
A CLI session is on no device, so `auth downloads` and the settings a device keeps refuse it until
`auth registry enroll <name>` registers it as one; do that on a config of its own.

Music is the Lar CLI's `music` group: `$S cli --as aiko -- music albums list`. `cli` needs no
`--app`, and refuses `--app music` with that hint.

The CLI is built from this checkout, so on the before side it talks to main's server: a command
that is new in the checkout fails there.

### iOS simulator

The movies iOS app (`apps/mobile/movies`), or with `--app music` the music iOS app
(`apps/mobile/music`) or with `--app photos` the photos iOS app (`apps/mobile/photos`), runs on a
simulator on `darwin` (set `MAC_HOST` for another Mac). All sign in to the core through the media
server's sign-in boundary. The music app needs an image
with the music client (`music_core`). The app's JavaScript comes from a Metro on this machine. For the before side, Metro serves a main checkout that `ios up`
makes with `git worktree` under the side's state. The simulator reaches the side as
`localhost:<port>` through ssh forwards for Lar's one port and Metro, so every address
matches the side's public URLs.

```sh
$S ios up [--side S] [--app movies|music|photos] [--device "iPhone 17 Pro"] [--udid ID] [--light] [--source DIR] [--no-sign-in] [--js dev|production]
```

`--js production` has Metro serve production JavaScript (`expo start --no-dev --minify`): no
React development checks, minified, as a release build runs it, though Hermes still compiles it
from source at each launch. Measure timings with it; the default, `dev`, runs several times
slower.

`--udid ID` installs and runs the app on a simulator someone else keeps, such as one T3's device
tools opened, instead of making one; `ios down` then leaves that simulator alone. `--no-sign-in`
stops once the dev client is installed and Metro runs, and prints the dev client's link to open,
for a lane whose driver opens the app and signs in itself, such as agent-device through T3's device
tools (`open dev.lmdevv.lar.music --url <link>`). The apps share one dev client cache, one build per app and its native
inputs; the music app's include its local native modules (`modules/`).

`--source DIR` has Metro serve another checkout's JavaScript, such as a PR's worktree, against
this side's server, so one stack verifies several app branches with this checkout's tooling.

`ios up` needs the side to be up with setup, and it stops before anything else when the Mac has
less than 3 GB free, or 10 GB when it must build the dev client. It does these steps in order:

1. It forwards Lar's port and Metro's to the Mac.
2. It starts Metro.
3. It creates and boots the simulator `media-verify-<run>-<side>`, in dark mode unless `--light`.
4. It installs the dev client. The build is named for the app's native inputs (`app.json`, its
   `package.json`, the lockfile, the asset names, and the music app's `modules/`, their code
   included, so a Swift change builds a new one) and lives at
   `~/media-ios/dev-client-<hash>`
   on the Mac, so every run and worktree with the same inputs installs the same build. When none
   matches, it syncs this checkout to `~/media-ios/verify-<run>`, runs `expo prebuild` there,
   and builds, which takes several minutes.
5. It turns off the dev client's own UI (its first-launch introduction, its floating button, and
   the gestures that open its menu), so screenshots show only the app.
6. It opens the app on Metro, connects to the side's server, and signs in as Lucía with her
   username and password (the music app: Connect to your server, the address, then Username,
   Password, and Sign in; the photos app the same, from Connect). Switching person is signing out, then
   `ios sign-in --as <person>`. A new simulator's first sign-in brings up iOS's `Save Password?`
   sheet over the app; `ios up` and `ios sign-in` answer `Not Now`.

It prints `ready: ios <side> on simulator <udid>` when the app shows its first tab. Then:

| Command                                          | Does                                                    |
| ------------------------------------------------ | ------------------------------------------------------- |
| `ios describe`                                   | Prints the screen's accessibility tree: `label = value \| type #id \| x,y wxh` |
| `ios find <label>`                               | Prints where `ios tap --label` would tap, or fails when it's off screen |
| `ios tap --label L` or `--id ID` or `-x X -y Y`  | Taps an element by its exact accessibility label or id, or a point |
| `ios type <text>`                                | Replaces the focused field's text                       |
| `ios sign-in [--as P]`                           | Connects and signs in as Lucía, or person P, from the welcome or sign-in screen |
| `ios swipe <x1> <y1> <x2> <y2>`                  | Swipes, in points                                       |
| `ios wait <label> [seconds]`                     | Waits until the label appears in the tree               |
| `ios shot <path.png>`                            | Saves a screenshot                                      |
| `ios record start <path.mp4>`, `ios record stop` | Records the screen to an H.264 MP4                      |
| `ios appearance light\|dark`                     | Switches the system appearance                          |
| `ios doctor`                                     | Checks the forwards, Metro, the simulator, and that the Mac reaches the web app and Convex |
| `ios offline on\|off`                            | Cuts the app off from its server, or brings it back, and leaves the app and Metro running: for a download that plays offline. `off` also restarts a forward that died |
| `ios orientation portrait\|landscape`            | Turns the simulator and checks the app's window turned  |
| `ios open <path>`                                | Opens an app path with the running app's scheme (`movies://`, `music://`, or `larphotos://`), such as `/title/<id>`, `/jam/<link>`, or `/albums`, and accepts iOS's `Open in` prompt |
| `ios matrix --out DIR [--orientations portrait,landscape] [--screens a,b]` | Movies app only. Screenshots each screen a layout change reaches, in each orientation, as `<device>-<orientation>-<screen>.png` |
| `ios timings [--runs N] [--out DIR] [--record]`  | Times N cold launches, each opening the records `timing_opens` names twice, then prints each metric's median, spread, and hitched samples from the `App.*` records the server received, and both machines' load; `--record` also records the screen to check the marks against (see [App timings](#app-timings)) |
| `ios force-error fatal\|rejection\|synthetic\|bundle\|forged` | Throws from a timer in the running app, leaves a promise rejection unhandled, rejects with a made-up name and stack, rejects from inside the bundle's module loader, or rejects with six look-alikes of an SDK error, through Metro's inspector, to check what the app reports |
| `ios down`                                       | Removes this side's simulator, Metro, and forwards      |

Read labels from `ios describe` before you tap; never guess coordinates. A label is the whole
accessibility label. When several elements share a label, `ios tap --label` picks a field or
button over plain text. It taps only an element whose centre is on screen: a row that scrolls
sideways lists cards past the edge too, so swipe the row first (`ios swipe 350 729 80 729` on an
iPhone 17 Pro's Continue Watching). Every tap is a touch held for 0.15 s, since AXe's instant
tap misses the tab bar. Every `ios` command takes `--side S`.

### App timings

The movies and music iOS apps report each cold launch and each open of a movies title or a music
album, artist, or playlist, and all three iOS apps report each unexpected error to `POST /api/app-events`, which writes `App.launched`,
`App.screenOpened`, and `Client.error` to the retained log (`@lar-media/mobile-core/app-events`).
`ios timings` reads those records back with `$S cli -- logs --grep App. --json`, so the numbers are
the ones the server received, and writes a pass folder, `captures/verify/<run>/<side>/app-timings/`
by default: `records.json`, the table as `timings.md`, `actions.tsv` (each launch and press with
the wall clock), `loads.tsv` (both machines' load), and `marks.ndjson` (each frame mark the app
wrote to the simulator's log, on the app's own clock).

Each timing has two ends, both refreshes the app's `LaunchClock` module saw through a frame mark
view laid over the content:

- **Content ready**: the first refresh after the content (not its placeholder) was committed and
  laid out, wherever it stood: under the splash screen, or partway through the push. Preloading
  on press or drawing a header from row data moves this one; later lanes watch it.
- **Content at rest**: the first refresh that shows the content in its place with the push over,
  faded in, and under no view such as the splash screen. A push's fixed length sets its floor, so
  it barely tells a fetched open from a kept one; it is the most the person can see.

All of them run on `CACurrentMediaTime`, the clock iOS stamps touches with. iOS gives no time at
which an ordinary frame was really shown, so each end also says whether it was **hitched**: its
callbacks skipped a refresh before it, or its callback ran past the refresh's target, so the app
was busy across a refresh and the frame can show a refresh or more after its target.
`marks.ndjson` gives each mark's two ends, when it entered the window (the commit of its content),
its gap, and how far past its target its callback ran. The table counts each metric's hitched
samples (drop or widen them), and a second table sets each screen's fetched and kept opens side
by side per end.

- **Cold launch**: the probe ends the app's process (`simctl terminate`) and opens it on Metro.
  Both metrics run from the process start the kernel records, an instant no screen recording shows:
  iOS's opening animation starts at the launch request, some tens to hundreds of milliseconds
  earlier, by a gap that varies. They end on Home's screen (loading or not) and Home's content
  (its rows and titles, not their artwork), each ready (committed, under the splash or not) and at
  rest (the splash gone).
- **Opens**: from the touch that ended the press to the opened screen's content ready, and to it
  at rest, no earlier than the native push's last frame. Each launch opens the
  same records, none asked for yet this launch; music then goes Back once and opens the artist
  again from its album; and after Back to Home each app opens the first record again. Each open
  reports its cache state, `fetched` (the screen asked for its content after it mounted) or `kept`
  (the SDK held it), and the table reports the two apart. The log names no record, so a slow
  sample is found by its screen and cache state, its time in `records.json`, and the probe's
  `actions.tsv`, which names what each press opened.

A cold launch on the dev client includes fetching the bundle from Metro through the ssh forward
(`bundle: "dev-server"` in each record), and the simulator runs on the Mac's CPU, so these are a
relative baseline to compare two builds by, never a phone's numbers. The Mac and this host are
shared, and load moves these numbers by more than most changes: each pass records both machines'
one-minute load at the start, before each launch, and at the end, and a pass over 0.4 per CPU on
the Mac or 0.5 on this host at any of them is **loaded**. `node scripts/app-timings.mjs compare
<app> <pass-1-dir> <pass-2-dir>` refuses a loaded pass, or one without `loads.tsv`, and prints why
instead of a difference (exit 3). Quiet is not enough for launches: two quiet passes of one build
on two simulators and Metro sessions moved the launch median 231 ms, while three passes on one
simulator spread 57 ms and opens moved under 10 ms either way. Compare runs made with the same
`--js` mode, device, and run count; to compare two builds, interleave their passes on one stack,
one simulator, and one Metro (`ios up --source <main checkout>`, then the branch, then main
again), discard every loaded pass, and trust a change only when it beats how far two quiet passes
of one build move.

`--record` checks the marks against the screen without the launch's zero, which no recording can
see. Within each launch, the app's own clock gives the time from Home's content mark to each open's
mark (`marks.ndjson`), and the recording gives the time between the same two frames; the two
differences share no zero point. `node scripts/app-timings-truth.mjs sheets <dir>` cuts a
storyboard of each launch and press from `truth.mp4`, every frame that changed with its time in the
recording; `frames <truth.mp4> <out.png> <seconds>...` cuts a closer look at chosen frames;
`settle <dir>` finds, per press, the first frame from which the opened screen stands within a pixel
of where it rests (`settled.tsv`, `rest_s`). Read off each launch's first frame showing Home's
content and, per open, the first frame showing its content at rest (`rest_s` for a kept open, whose
content slides in with its screen; for a fetched one, the later of `rest_s` and the frame its
content appears), write them to `truth.tsv` in the pass folder (`launch`, `open`, `home_s`,
`open_s`), and run `node scripts/app-timings-truth.mjs judge <dir> [frame-ms]`. A later lane
compares main and branch with the same marks, so a steady offset cancels: every open with no
hitched mark must agree within three frames (50 ms), and the table gives each screen and cache
state's spread. A push holds the screen 2 px from rest for about 65 ms before it snaps into
place, so a mark mounted mid-push can land in that hold, up to three frames early. Content ready
has no frame to compare with during a slide; `judge` checks it against the log instead: never
after rest, and a frame or two after the commit that mounted the content.

To see a forced error arrive: `ios force-error rejection`, then the Home button, which sends the
batch; and `ios force-error fatal`, which ends the app or shows its error screen with the report
saved, then `ios up`'s link again (or `ios timings --runs 1`) to launch it, which sends the saved
report after Home's first frame. A report carries only numbers and members of sets fixed in the
code: its class from a fixed list, the route pattern from the app's route list, and each frame as
`{ source, line, column }`. The `fatal` and `rejection` errors' text names a made-up person, title,
file, and server (`PRIVATE` in `app-force-error.mjs`); `synthetic` renames its error to a made-up
person and puts a title, a file, and a host in its stack (`SYNTHETIC`); `$S cli -- logs --grep
<word> --json` finds none of them. `forged` rejects with six look-alikes of an SDK error, each with
an SDK tag and its own request id (`FORGED`): its reports name them `NotAnError`, `Other`, or
`TypeError`, never `TransportError`, and the log holds none of the ids. `bundle` rejects from inside
Metro's module loader, so its top frames are positions in the bundle: `$S cli -- logs --grep
Client.error --json | node scripts/symbolicate.mjs <map>` turns them into source lines, with Metro's
map of the bundle it served (the bundle's address with `.map` in place of `.bundle`) or, for a
release build, `main.jsbundle.map` from `scripts/ios-release-bundle.sh` at the release's tag. A
report goes out only under the account that was signed in when it happened; a sign-out or another
account drops it.

### Hardware paths

`$S hardware [--side S] none|qsv|vaapi` moves a running side to another `HARDWARE_ACCELERATION`:
Compose recreates its container with the GPU override or without it, keeping the data and the
port, and the command waits for health as `up` does. `$S hardware-matrix [--side S] [--paths
cpu,qsv,vaapi] [--rows ROW,...]` plays a fixture per video stage on each path through the
service's playback negotiation, judges the bytes it serves and where each stage ran, and writes
`captures/verify/<run>/hardware-matrix/grid.md`, `grid.tsv`, and `grid.json`, with each cell's
evidence beside them. `$S apple-check [--side S] [--paths P] [--rows R]` has AVFoundation on the
Mac read the bytes each cell was served, or the MP4 files named, and says whether it exposes a
video track, how many frames it decodes, and whether it calls the track HDR: a grid `PASS` checks
the bytes with ffmpeg only. `$S apple-check [--side S] --playlist URL` plays a stream the side
negotiated in AVPlayer on the Mac, through a forward of the side's port, and prints the range
AVPlayer read from its variant and the transfer of the frames it played.
`$S transcode-bench [--source DIR|REV] [--label L]` needs no side: it plans each encode with a
checkout's own service code, runs the service's ffmpeg arguments on both ffmpeg builds and every
path, and writes each encoder's quality, bitrate, peaks, keyframes, speed, and CPU and GPU time to
`captures/verify/<run>/transcode-bench/<label>/`; `transcode-bench compare [--allow-dirty] A B` sets two runs side
by side. [features/hardware-transcoding.md](features/hardware-transcoding.md) says how to run all
three for a PR and how to read them.

## Evidence

Evidence lives in `captures/verify/<run>/`, under `before/` and `after/`, and survives `down`.
Proof standards:

- Drive the real user path: the UI, the CLI, or the simulator. Never internal setters, direct
  Convex calls, or test-only endpoints.
- Capture the action and the resulting state, not just the final screen. A recording or a
  screenshot plus an ARIA snapshot (`snapshot --path`) or an `ios describe` dump.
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

`publish` turns every video into an H.264 MP4 under 10 MB, which is GitHub's limit for an image
and, on a free plan, for a video. It writes a `## Screenshots and video` block between
`<!-- verify-media:start -->` and `<!-- verify-media:end -->` and leaves the rest of the PR
description alone. One manifest holds a run's captures from both apps, so one block shows them
all. `publish --dry-run` without `--pr` prints the block alone. Each file goes in as an `![alt](./captures/…)` reference, the only form that
`gh pr edit --attach` rewrites; `gh` uploads it to `github.com/user-attachments` and rewrites the
path. `publish` then turns each uploaded video reference into a bare asset URL on its own line,
which GitHub plays inline, reads the description back, and fails if a `./captures/` path is left.
Publishing again replaces the block. To check an upload, fetch it with `curl -sL`: the asset
redirects to a signed S3 URL that answers `HEAD` with 403 and `GET` with 200. The repo is public,
so anyone with a link can open an upload. Never capture secrets: a new API key, a device code, or
an invite link, or an API key screen right after it made a key.

## Cleanup

```sh
$S down                 # both sides: simulators, Metro, forwards, browser hosts, projects, volumes, the built images
$S down --side before   # one side
$S down --purge         # also remove the iOS build cache on the Mac (~/media-ios/verify-<run>, and dev-client-<hash> for this checkout)
```

`down` stops only what this run started: processes by the pids it recorded (the browser host
stops its own namespace, relays, and sockets with it), and Docker resources
by this side's Compose project label, which also finds them when the state folder is gone. It
never kills by process name. The demo library image stays for the next run. Evidence in
`captures/verify/<run>/` stays; clear it yourself when you no longer need it.

## Helpers

- `scripts/verify-media.sh` is the entry point for everything above. `$S` with no command prints
  its usage.
- `scripts/browser.mjs` is the browser host that `up` starts and `browser` talks to. Run it
  directly only to debug the host. Its log is `${TMPDIR:-/tmp}/media-verify/<run>/<side>/browser.log`.
- `scripts/evidence.mjs` keeps the manifest and publishes it. `$S evidence` calls it.
- `scripts/app-timings.mjs` and `scripts/app-timings-truth.mjs` are `ios timings`' arithmetic and
  its check against a recording; `scripts/symbolicate.mjs <map>` turns the frames of the
  `Client.error` records on its input into source lines (see [App timings](#app-timings)).
- `scripts/contact-sheet.sh OUT.png COLUMNS WIDTH FILE...` tiles screenshots, such as an `ios
  matrix`, into one captioned image for a review or a PR.
- `scripts/compare-shots.sh BEFORE_DIR AFTER_DIR [GLOB]` compares same-named screenshots below the
  status bar and prints `same` (no pixel moved by more than 2 of 255) or the largest change, exiting 1 when any differ: the check that a change
  left the iPhone alone.
- `$S lyrics-probe [--side S]` makes `/media/lyrics-probe` inside the side's container and prints
  that path: two 40-second songs cut from a demo song, `Timed Probe` with a timed `.lrc` beside it
  and `Plain Probe` with a plain `.txt`. The demo songs have no lyrics, so add this folder as a
  Music library to verify them (`features/music/lyrics.md`).
- `$S formats-probe [--side S]` writes the Formats album, one 30-second song per audio format the
  music scanner accepts, into the side's fixtures folder and prints `/media/verify-fixtures/formats`
  to add as a Music library. `$S formats-check [--side S]` then reads each song from the CLI's
  search and plays it in the music web app in a tab of its own (`scripts/formats-check.mjs`),
  prints a row per format, and exits 1 when any row fails (`features/music/formats.md`). Both read
  the table in `apps/media/src/music/testing/audio-formats.ts` that music's tests read.
- `scripts/core-seed.mjs` creates the movies [demo data](#demo-data) after setup and checks what
  each person sees, and its `wait` waits for the first scans. `scripts/music-core-seed.mjs` makes
  music's. `up` calls both.
- `scripts/transcode-bench.mjs` is the transcode benchmark's table (scenes, sizes, paths, codecs,
  builds) and its arithmetic; `scripts/transcode-bench-clips.mjs` cuts its scenes and scores an
  output against one; `scripts/transcode-bench-plan.mjs` plans its encodes with a checkout's
  service code, and `scripts/transcode-bench-run.mjs` runs and scores them for `transcode-bench`.
  `scripts/transcode-bench-scenes.mjs` is the scan that chose the scenes.
- `scripts/hardware-matrix.mjs` is the hardware matrix's table (fixtures, client profiles, rows,
  and where each operation must run) and the logic that judges a cell;
  `scripts/hardware-matrix-run.mjs` drives a side for `hardware-matrix`. `scripts/apple-check.swift`
  is what `apple-check` compiles and runs on the Mac.
- `node --test .agents/skills/verify-media/scripts/*.test.mjs` runs the skill's own tests, which need no
  stack: the browser host serves pages of both apps from local servers, in its namespace and on
  the host network, `evidence` builds one block from both apps' captures, and the hardware matrix's
  table, parsers, and verdicts read real ffmpeg output.
- `scripts/check-network.mjs [--trials N] [--image IMG]` proves the [network view](#network-view)
  on this host, with no stack. It runs one browser host on the host network and one isolated,
  stops a bridge container of its own (`media-verify-netcheck-<pid>`, default image
  `ghcr.io/lmdevv/lar:main`) while each has requests waiting, and prints what each lost. It
  exits 0 when the isolated host lost none and the host-network one lost some, 1 when the isolated
  one lost any or failed, and 2 when the control lost none, which proves nothing. The container can fail
  requests in other browsers on this host, so run it only to check the isolation.

## Feature map

`features/README.md` indexes what movies and the account client do and what proves each feature
works, and `features/music/README.md` does the same for music. Read the feature's file before you
drive it, and add to the map when a change adds a feature.

## Gotchas

- `open` returns when the page has loaded, before the app's data arrives: a `snapshot` straight
  after it can print an empty `main`. `wait` for an element first.
- `Recently added` follows the order each side scanned its files, so Home's row and a grid's
  default order differ between two sides with the same data. Pick `Sort`, `Name` before you compare
  a grid, and expect that row to differ.
- `--show-actions` draws a pointer and step titles on the page while a recording runs, and they
  also show in screenshots taken then. Take stills outside a recording.
- A recording runs in real time, and scripted steps finish in about a second, too fast to follow.
  Pause a second or two after each step's result (`sleep 2` between commands) and before
  `record-stop`, so a reviewer sees each state. A still page holds its last frame.
- A movies page that isn't signed in is sent to `/`, the account client, to
  sign in. Signing out in `/movies` signs out the page's account client too: they share one
  session per browser context.
- The player hides its controls while the video plays, and the video then takes the clicks. Hover
  the player first (`hover --testid player-video`), then click a control.
- A title with progress shows `Resume <time>` and `Play from start` instead of `Play`. Playback in
  one recipe changes what the next one sees on both the web and the CLI.
- Progress, My List, and history are per person. A second page signed in as another person sees
  other rows.
- The before side runs main's server with the CLI and dev client built from this checkout. If the
  change is in the CLI or in native iOS code, the before side shows the new client against the old
  server. Say so beside that evidence.
- Music's app scrolls inside its own panels, not the page, so `screenshot --full` captures only
  the window there. To show something below the fold, screenshot its element.
- In music, a shortcut key such as `n` or `/` types into a focused field instead. Open a page
  where focus is outside fields, such as an album, before you press it.
- In music, the queue is the person's, but whether a page plays and where in the song is that
  page's own.
- The simulator shares the Mac's network. `localhost` there is the Mac, reached through the ssh
  forwards. Without them the app can't reach the server.
- Metro started with `CI=1` stops watching files, and the app keeps the old bundle. `ios up` does
  not set it; don't add it.
- `ios type` pastes through the simulator's pasteboard and replaces the field's text: AXe's own
  typing drops characters in the app's fields. It sends US keyboard characters only.
- `ios record` captures the whole screen at device resolution. `evidence publish` shrinks a clip
  over 10 MB to 720 pixels wide; keep iOS clips under a minute.
- agent-device's `record stop` through T3's device tools can fail on a recording over about 40 MB
  (`Remote artifact download timed out`, or `aborted`) after the recording itself finished. The
  clip is at `/private/tmp/agent-device-recording-*.mp4` on the Mac: copy it with `scp`, then
  delete it there.
- The Mac's disk is nearly full. A dev client build takes about 7 GB there (3 for the synced
  checkout, 4 for the build, deleted once the app is copied out). `down --purge` frees the
  checkout and this checkout's dev client, which other runs with the same native inputs share.
- On an iPad the tab bar sits at the top as a toolbar of radio buttons (`Home = 1 | RadioButton`, or `Photos` in the photos app),
  so look for those, not `Tab Bar`. Pick a size with `ios up --device`, such as `"iPad mini (A17
  Pro)"` or `"iPad Pro 13-inch (M5)"`, and run `ios matrix` once per device: one side holds one
  simulator, so `ios down` and `ios up --device` again for the next size. The shared dev client
  makes that about a minute.
- AXe describes a point in portrait coordinates but taps in the screen's current ones, so in
  landscape a point from `ios describe` is not where `describe-ui --point` looks.
- `ios open` answers iOS's prompts through agent-device's `alert` command, which also reports the
  app's own sheets (such as Seasons). `ios matrix` therefore stops only on system prompts, which
  end in a question or ask for permission. Compare two matrices only when both ran the same
  `--screens` list: a screen opened after a sheet can open inside it.
- iOS's own sheets, such as `Save Password?`, aren't in `ios describe`, which lists the app's
  elements only. When taps stop doing anything, take an `ios shot` and look.
