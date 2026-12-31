# Helpers

`S` stands for the helper, `.agents/skills/verify-media/scripts/verify-media.sh`; run every command from the repo root.

`scripts/` here is `.agents/skills/verify-media/scripts/`.

## Scripts

- `verify-media.sh` is the entry point for everything in [SKILL.md](../SKILL.md). `$S` with no
  command prints its usage.
- `browser.mjs` is the browser host that `up` starts and `$S browser` talks to. Run it directly only
  to debug the host. Its log is `${TMPDIR:-/tmp}/media-verify/<run>/<side>/browser.log`.
- `lib/side-state.mjs` is the only writer of a side's `side.json`: its phase, the worktree it belongs
  to, its limits, and the processes it started. `lib/process-owner.mjs` stops a process only when its
  pid, start time, and command line are still the ones recorded. `lib/browser-engine.mjs` starts the
  Chromium or the WebKit, on this machine or on the Mac.
- `evidence.mjs` keeps the manifest and publishes it. `$S evidence` calls it. To check an upload, fetch
  it with `curl -sL`: the asset redirects to a signed S3 URL that answers `HEAD` with 403 and `GET`
  with 200.
- `compare-shots.sh [--crop-top N] BEFORE_DIR AFTER_DIR [GLOB]` compares same-named screenshots
  below the status bar and prints `same` (no pixel moved by more than 2 of 255) or the largest
  change: the check that a change left the iPhone alone. Without `--crop-top`, it crops only exact
  Apple iPhone portrait and iPad simulator pixel sizes and compares other sizes (including desktop
  and mobile `--full` web shots) whole; pass `--crop-top 0` to compare any screenshot whole even if
  it matches an exact simulator size. Two sizes are a difference. It exits 1 when any pair differs,
  can't be read, or is missing from AFTER, and when it compared nothing.
- `contact-sheet.sh OUT.png COLUMNS WIDTH FILE...` tiles screenshots, such as an `ios matrix`, into
  one captioned image for a review or a PR.
- `app-timings.mjs` and `app-timings-truth.mjs` are `ios timings`' arithmetic and its check against a
  recording; `symbolicate.mjs <map>` turns the frames of the `Client.error` records on its input into
  source lines (see [App timings](./app-timings.md) and [Fault injection](./fault-injection.md)).
- `core-seed.mjs` creates the movies [demo data](./demo-data.md) after setup and checks what each
  person sees, and its `wait` waits for the first scans. `music-core-seed.mjs` makes music's. `up`
  calls both.
- `$S lyrics-probe [--side S]` makes `/media/lyrics-probe` inside the side's container and prints
  that path: two 40-second songs cut from a demo song, `Timed Probe` with a timed `.lrc` beside it
  and `Plain Probe` with a plain `.txt`. The demo songs have no lyrics, so add this folder as a Music
  library to verify them ([Lyrics](../features/music/lyrics.md)).
- `$S formats-probe [--side S]` writes the Formats album, one 30-second song per audio format the
  music scanner accepts, into the side's fixtures folder and prints `/media/verify-fixtures/formats`
  to add as a Music library. `$S formats-check [--side S]` then reads each song from the CLI's
  search and plays it in the music web app in a tab of its own (`formats-check.mjs`), prints a row
  per format, and exits 1 when any row fails ([Audio formats](../features/music/formats.md)). Both
  read the table in `apps/media/src/music/testing/audio-formats.ts` that music's tests read.
- `transcode-bench*.mjs` and `hardware-matrix*.mjs` are the benchmark and the matrix, and
  `apple-check.swift` is what `apple-check` compiles and runs on the Mac
  ([Hardware paths and the transcode benchmark](./hardware-and-bench.md)).
- `check-skill.mjs` checks this skill's own files (see [Tests](#tests)).
- `check-network.mjs [--trials N] [--image IMG]` proves the [network view](#network-view) on this
  host, with no stack. It runs one browser host on the host network and one isolated, stops a bridge
  container of its own (`media-verify-netcheck-<pid>`, default image `ghcr.io/lmdevv/lar:main`) while
  each has requests waiting, and prints what each lost. It exits 0 when the isolated host lost none
  and the host-network one lost some, 1 when the isolated one lost any or failed, and 2 when the
  control lost none, which proves nothing. The container can fail requests in other browsers on this
  host, so run it only to check the isolation.

## Launch details

`up` runs these steps in order and prints how long each took:

1. Build `media:verify-<run>` from `deploy/image/Dockerfile`, or pull `ghcr.io/lmdevv/lar:main` for
   `before`.
2. Mount `/media/library` read-only from `deploy/demo-library/image` (pulled once per machine; see
   [Demo data](./demo-data.md)) and mount the side's `fixtures` at `/media/verify-fixtures`.
3. Start Compose and wait up to `LAR_VERIFY_HEALTH_SECONDS` (default 360 s) for `/api/health` to
   report `"backend":"connected"`. On timeout or container exit, print the last log lines, whether
   the URL ever answered, and `ip route get` for the container's bridge IP (a `tailscale0` or VPN
   route blocks host access), then remove the side.
4. Start the browser host and run first-run setup in `/` (`lucia` / `password123`, `Movies`,
   `Shows`, and with music `Music`; 21-minute step limit).
5. Sign Lucía's CLI in and wait until every library is scanned and no scan, metadata, or
   scrub-thumbnail job is pending or running (`core-seed.mjs wait`). Non-transient CLI errors fail
   immediately; queued retries do not hold the wait.
6. Seed the demo people, grants, watching, playlists, and likes, and verify each person's view.

## Page options

The first command naming a new `--page` creates its browser context (its own device and sign-in):

- `--device "iPhone 15"` (any Playwright device name) or `--width W --height H` sets viewport and UA.
- `--light` / `--dark` overrides the default theme (movies defaults dark, music defaults light).
- `--tab-of P` opens another tab in page `P`'s existing context (same app, cookies, storage, and
  sign-in); `close-page` closes that tab alone.
- `--cast-fake` installs `apps/web/movies/e2e/playback/cast-fake.ts` (`Living Room TV`) in Chromium
  in place of Google's Cast SDK; `cast` and `cast-state` drive and inspect it.

## WebKit

`$S browser --engine webkit` opens its pages in the Mac's WebKit.

- The host starts Playwright's WebKit on `darwin` through ssh (`MAC_HOST` names another Mac) and
  forwards the side's port to it, so `localhost:<port>` is the side there too. When the Mac lacks the
  WebKit build of this repo's Playwright, the error says what to run.
- A dropped connection to the Mac ends the WebKit pages, and the next command on one says so. Sign in
  again; the Chromium pages carry on.
- The Mac gives a port to one forward at a time. When `ios up` or `ios offline off` wants the side's,
  the browser host gives its own up and WebKit goes through the simulator's.
- `LAR_VERIFY_WEBKIT=local`, read at `up` and `browser restart`, uses the WebKit on this machine
  instead, for a Mac or a CI host.

## A CLI sign-in of its own

`auth login` may name a config of its own, to verify a sign-in itself:
`$S cli --as probe -- auth login --server http://localhost:<port>/convex` prints a device code to
approve at `/device`, and `--api-key` or `--username U` reads the key or password from stdin. After
`up --no-setup` and the owner step, the same command without `--as` signs Lucía's CLI in. A CLI
session is on no device, so `auth downloads` and the settings a device keeps refuse it until
`auth registry enroll <name>` registers it as one; do that on a config of its own.

## Upgrade a side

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

## Tests

```sh
nix develop -c node --test .agents/skills/verify-media/scripts/*.test.mjs
node .agents/skills/verify-media/scripts/check-skill.mjs
```

The first runs the skill's own tests, which need no stack. Run them in `nix develop`: the benchmark's
scorer needs an ffmpeg with `libvmaf`, which the dev shell has and many systems' own ffmpeg lacks
(`FFMPEG_PATH` and `FFPROBE_PATH` name another build). Stand-ins for `docker`, `ssh`, and `gh` take
the place of the real ones, whatever the shell's startup files do to `PATH`, so no test reaches a
container or a PR. One suite in `browser-engine.test.mjs` does drive the real WebKit on the Mac; it
is skipped, saying why, when the Mac doesn't answer.

The second checks the docs, and `check-skill.test.mjs` runs it too:

- Each feature file has the four H2 sections of the feature entry contract, in order, `Preconditions:`
  opens its driving section, and its folder's README lists it.
- No feature file goes around the app: container control and the core's admin key are banned there.
- Each `lar` command a feature file cites is one the CLI has, with flags it takes, read from the
  command list the CLI is generated from.
- Each `$S` command any of the files cites is in the helper's usage.
- Each relative link leads to a file, and to a heading in it.

CI's checks job and the pre-commit hook run it on every change, so renaming a CLI command that a
feature file cites fails there until the file follows.

## Network view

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
