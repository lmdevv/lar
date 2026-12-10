---
name: verify-media
description: Run disposable before/after Lar stacks (this checkout and main) on a demo library, drive the movies and music web apps, the `lar` CLI, and the iOS apps on a Mac simulator, and publish screenshots and videos to the PR. Use to verify a web, CLI, backend, media, music, or iOS change end to end, to reproduce a user-facing bug, or to put visual evidence on a PR.
---

# Verify Lar

This skill runs Lar's all-in-one image on a demo library, mounted read-only, as two sides. `after`
is built from this checkout and is every command's default side; `before` is main's last published
image, `ghcr.io/lmdevv/lar:main`. Each side serves the account client at `/`, movies at `/movies`,
and music at `/music` on one port, and everyone signs in once at `/`.

You drive a side through three surfaces: a Chromium that stays open between commands, the built
`lar` CLI signed in as each seeded person, and the movies or music iOS app on a simulator on the
Mac `darwin`. Run every command from the repo root. `S` is shorthand for the helper:

```sh
S=.agents/skills/verify-media/scripts/verify-media.sh
```

Your shell may not keep variables between tool calls. Spell out the full path, or set `S` in the
same command.

## Isolation

`LAR_VERIFY_RUN` names a run and defaults to the checkout's directory name. Everything a side owns
is named `media-verify-<run>-<side>`; never drive or touch anything else. The owner runs a real Lar
on this host, with real data: the `lar-core-convex` container and the `lar-server` and `lar-proxy`
units. Run `lar` only through `$S cli`, since the shell's `LAR_*` settings point at the owner's
server.

## Launch

Prerequisites: Docker 28 or later (image mounts), Node 24, pnpm, `pnpm install` done in this
checkout, and ffmpeg for recordings.

```sh
$S up                  # the after side: build the image from this checkout
$S up --side before    # the before side: pull ghcr.io/lmdevv/lar:main
```

A warm `up` takes two to three minutes; a cold image build adds several. `$S --help` lists `up`'s
flags and every other command.

### Upgrade

`$S upgrade [--side S] --image IMG` recreates a side's container from another image on the same
data, as an owner updates Lar; open pages keep the build they loaded.

- **Images.** Build each with plain `docker build -f deploy/image/Dockerfile -t <name> .` from
  the checkout it should hold, without the `media.verify.run` label: `down` deletes every image
  labelled with its run and side, under every tag. Start with `up --image <first>`, and remove both
  images yourself when you're done.
- **Another release.** In a second worktree, `scripts/set-release.sh 0.99.0` stamps every
  manifest with that version, so the image built there reports it.

### Demo data

Every side starts from the same library and people, so evidence from any machine looks alike and
shows nothing personal. [features/README.md](features/README.md) lists who sees what, and
[docs/demo-library.md](../../../docs/demo-library.md) lists the library.

## Doctor

Run `$S doctor [--side S]` first, and again whenever anything looks off. It exits non-zero on any
`FAIL`. The `before` side often reports the checkout's version even when the code differs, because
the `:main` tag moves only when the Image workflow publishes.

## Drive

### Browser

`$S browser --help` lists its commands, how to name an element, and the flags that make a page.
When you don't know an element's name, run `$S browser snapshot --in main` and read the names from
the tree. Sign a page in as anyone with `$S browser sign-in --page aiko --username aiko`, or
`--app music --page aiko-music` for music.

### CLI

`$S cli [--as mateo|aiko|sam|kids] -- <args>` runs this checkout's `lar` as Lucía or a seeded
person; `$S cli -- --help` lists its commands.

### iOS simulator

The movies iOS app (`apps/mobile/movies`), or with `--app music` the music iOS app
(`apps/mobile/music`), runs on a simulator on `darwin` (set `MAC_HOST` for another Mac). The app's
JavaScript comes from a Metro on this machine; for the before side, Metro serves a main checkout
that `ios up` makes with `git worktree` under the side's state. The simulator reaches the side as
`localhost:<port>` through ssh forwards, so every address matches the side's public URLs.

`$S ios --help` lists `ios up`'s flags and the other `ios` commands. With `--no-sign-in`, a lane
whose driver opens the app itself, such as agent-device through T3's device tools, opens the
printed link (`open dev.lmdevv.lar.music --url <link>`). Both apps share one dev client cache per
native inputs; the music app's include its local native modules (`modules/`).

Read labels from `ios describe` before you tap; never guess coordinates.

### App timings

`$S ios timings` times cold launches and screen opens from the `App.*` records the server
received; `scripts/app-timings.mjs`, `scripts/app-timings-truth.mjs`, and
`scripts/app-force-error.mjs` say what each number and forced error means. The numbers are a
relative baseline to compare two builds by, never a phone's. To compare two builds, interleave
their passes on one stack, one simulator, and one Metro (`ios up --source <main checkout>`, then
the branch, then main again), discard every loaded pass, and trust a change only when it beats how
far two quiet passes of one build move.

To see a forced error arrive: `ios force-error rejection`, then the Home button, which sends the
batch; or `ios force-error fatal`, then `ios up`'s link again (or `ios timings --runs 1`), which
sends the saved report after Home's first frame. A report goes out only under the account that was
signed in when it happened.

### Hardware paths

[features/hardware-transcoding.md](features/hardware-transcoding.md) says how to run
`hardware`, `hardware-matrix`, `apple-check`, and `transcode-bench` for a PR and how to read them.

## Evidence

Evidence lands in `captures/verify/<run>/` and survives `down`. Proof standards:

- Drive the real user path: the UI, the CLI, or the simulator. Never internal setters, direct
  Convex calls, or test-only endpoints.
- Capture the action and the resulting state, not just the final screen: a recording, or a
  screenshot plus an ARIA snapshot (`snapshot --path`) or an `ios describe` dump.
- Verify the side effect behind what's visible: real video or audio with `wait-video` or
  `wait-audio`, which read the media elements, not the player's buttons; the stream's `mode` in
  `$S logs`; stored data with a read-only `$S cli -- <command>`, kept with its stdout, stderr, and
  exit code; or files in the container with `docker exec`.
- For a change, capture the same journey on both sides, with the same theme and data. The before
  side is the parent's behavior; a difference you can't explain is a finding.
- Name the feature and entry point with every artifact. Report an unreachable path with the
  command you tried and the precondition it lacked; never report a skipped entry point as verified
  through another.

### Put it on the PR

A PR that changes what a user sees ships before and after screenshots of each changed screen, at
desktop and phone size for the web, and a short video of the changed flow. A new screen has only an
after. Add each pair with `$S evidence add --label L [--before F] [--after F]`, then run
`$S evidence publish --pr <number>` (`--dry-run` prints the block first).

To check an upload, fetch it with `curl -sL`: the asset redirects to a signed S3 URL that answers
`HEAD` with 403 and `GET` with 200. The repo is public, so anyone with a link can open an upload.
Never capture a secret: a new API key, a device code, or an invite, session, or guest link.

## Cleanup

`$S down [--side S] [--purge]` removes what this run started. Evidence stays; clear it yourself
when you no longer need it.

## Feature map

`features/README.md` indexes what movies and the account client do and what proves each feature
works, and `features/music/README.md` does the same for music. Read the feature's file before you
drive it, and add to the map when a change adds a feature.

## Gotchas

- `open` returns when the page has loaded, before the app's data arrives: a `snapshot` straight
  after it can print an empty `main`. `wait` for an element first.
- A recording runs in real time, and scripted steps finish in about a second, too fast to follow.
  Pause a second or two after each step's result (`sleep 2` between commands) and before
  `record-stop`, so a reviewer sees each state. A still page holds its last frame.
- The before side runs main's server with the CLI and dev client built from this checkout, so a
  command or native change that is new in the checkout fails there or meets the old server. Say so
  beside that evidence.
- Music's app scrolls inside its own panels, not the page, so `screenshot --full` captures only
  the window there. To show something below the fold, screenshot its element.
- On an iPad the tab bar sits at the top as a toolbar of radio buttons (`Home = 1 | RadioButton`),
  so look for those, not `Tab Bar`.
- AXe describes a point in portrait coordinates but taps in the screen's current ones, so in
  landscape a point from `ios describe` is not where `describe-ui --point` looks.
- `ios open` answers iOS's prompts through agent-device's `alert` command, which also reports the
  app's own sheets (such as Seasons). `ios matrix` therefore stops only on system prompts, which
  end in a question or ask for permission. Compare two matrices only when both ran the same
  `--screens` list: a screen opened after a sheet can open inside it.
- iOS's own sheets, such as `Save Password?`, aren't in `ios describe`, which lists the app's
  elements only. When taps stop doing anything, take an `ios shot` and look.
