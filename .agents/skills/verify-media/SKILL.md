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
flags and every other command. Every side starts from the same demo library and people, which
[features/README.md](features/README.md) lists.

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

`$S ios up [--app music]` runs the movies or music iOS app on a simulator on the Mac; read
[features/ios.md](features/ios.md) before you drive it.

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
drive it, and add to the map when a change adds a feature. Two guides cover a tool rather than a
feature: [features/app-timings.md](features/app-timings.md) times the iOS apps, and
[features/upgrade.md](features/upgrade.md) updates a running side to another image.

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
