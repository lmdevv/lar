# 0016. Use one config shape and align dependency versions

- Status: Accepted, 2026-11-03. Amended 2026-11-12 with the first [media] release,
  2026-11-15 when `legacy/music` and its own settings were deleted, and 2026-12-04 with the
  `LAR_` prefix, when every client began comparing its release with the server's, and with the
  update check.
- Decisions: D32, D33, D55

## Context

Movies reads settings such as `MOVIES_BIND`, `MEDIA_BASE_URL`, and `TRANSCODE_DIR`, publishes two
ports, and keeps state in several volumes. Music has its own names, such as `PUBLIC_URL`,
`MEDIA_DATA_DIR`, and `STREAM_SIGNING_KEY`, and both claim `/data`.
Versions also differ. Movies pins `effect` 4.0.3 and Expo 58.0.14. Music pins `effect` 4.0.2,
Convex `^1.45.0`, and Expo 58.0.17.

Movies releases one version for the image, the Nix packages, the npm CLI, and the CLI binaries.
`scripts/check-version.sh` fails while any workspace package carries another version. The iOS app's
store version is exempt.

## Decision

- **Config.** One environment prefix (`MEDIA_`, ADR 0001), one public URL, one port, and one data
  root with a folder per domain.
- **Versions.** Effect 4.0.3, Convex 1.46, and Expo 58.0.17 across the repo.
- **Releases.** The server, the SDK, and the CLI release under one version. Each client has its own
  version.
- Movies' version check (`scripts/check-version.sh`) stays.

## Consequences

- Every setting is renamed once, in phase 2, and `scripts/check-deploy.sh` keeps naming any
  setting missing from the Compose files, `nix/module.nix`, the media service's
  README, or the docs site's settings page.
- A domain's state lives under its own folder in the data root, so the domains' paths no longer
  clash.
- Music moves to Effect 4.0.3 and Convex 1.46. Movies moves to Expo 58.0.17.
- Both products already use some `MEDIA_` names with their own meanings, such as movies'
  `MEDIA_BASE_URL` and `MEDIA_SERVICE_API_KEY` and music's `MEDIA_DATA_DIR` and
  `MEDIA_SERVICE_SECRET`. Old music under `legacy/music/` kept its own settings until it was
  deleted on 2026-11-15, so until then a renamed setting could not take a name that old music read
  with another meaning.
- The version check covers the server, the SDK, and the CLI. Clients keep versions of their own,
  as movies' iOS app does today.

## Alternatives rejected

- One version for everything, clients included. Each client releases on its own.
- Separate settings per product. One prefix and one public URL cover the whole install.

## Edge cases settled

- The data root has one folder per domain, such as one for movies and one for music.
- A client's version does not have to match the server's.

## The first [media] release (amended 2026-11-12)

The first release (p4-release, D55) ships the server, the SDK, and the CLI at the end of the
movies port, without a music client.

- **0.3.0.** The next minor version after [movies] v0.2.0: before 1.0, a release that breaks
  compatibility moves the minor version, and this one is a fresh install that nothing migrates to
  (D03). It is stable, not a pre-release, so `scripts/release-channel.sh` makes it npm's `latest`,
  the latest GitHub Release, and the image's `:latest` and `:0.3`, which the README's install and
  Compose's default image follow. It is not 1.0 while the music client is missing.
- **One version, one source.** Every workspace package carries it, and `scripts/check-version.sh`
  still fails while one does not, or while a release tag names another version. The iOS app's
  store version stays its own.
- **The image says its version.** The image is labelled `org.opencontainers.image.version`. A
  build given `MEDIA_VERSION` refuses one the packages do not carry, `scripts/stack-e2e.sh` and the
  Image workflow build with it and check the label, and a published tag's image takes the same
  version from the tag. A build without it, such as `docker compose build`, leaves the label empty.
- **Matched pieces.** The build-time check keeps one version across the server, the SDK, the
  CLI, the image, and the Nix packages, so a release's pieces always match one another. At run
  time each client compares its own release with the server's (below). The v0.2.0 CLI
  (`movies`, from `@lmdevv/movies`) cannot sign in to 0.3.0: old movies' Convex address answers
  Not Found (`unavailable`), and the core refuses a sign-in that does not come through the
  server's sign-in route (`forbidden`). No command reaches the core.

## The LAR_ prefix (amended 2026-12-04)

The product is named Lar (ADS-443, ADR 0001), and its one environment prefix is `LAR_`. Every
setting this repo reads by a `MEDIA_` name takes `LAR_` in its place, the build's
`MEDIA_VERSION` argument included. The names the products used before the merge, in the context
above, stay as they were.

- **Nothing reads an old name.** A Compose install renames its `.env` once
  (`docs/operations.md`). Until then `compose.yaml` stops `docker compose pull` and `up` with a
  message naming the rename, so an upgraded install never starts on the defaults. The NixOS
  module sets its settings itself, so its installs need nothing.
- **The ticket key ring moves.** Each install's core deployment holds `MEDIA_TICKET_KEYS`. The
  core's configure step, which every start runs, copies it to `LAR_TICKET_KEYS` when that is unset
  and then removes it. Tickets issued before the upgrade still verify, and a start that stops
  between the two steps finishes on the next. No other value persists under a `MEDIA_` name.

## Release checks at run time (amended 2026-12-04)

The owner updates the server first, so the iOS apps, open web tabs, and the CLI often run an
older release than their server, and an answer they can't read used to fail as "Something went
wrong. Try again." (ADS-475). Now every client compares its release with the server's and says
which side to update. The checks only tell: no client keeps a fallback for an older server.

- **The rule.** `updateFor` in `packages/contracts/src/release.ts`: releases with the same major
  and minor numbers work together, such as an app at 0.11.1 with any 0.11.x server, and
  otherwise the side on the older release updates. After an answer a client couldn't read,
  `updateAfterUnreadable` names the older side even within one minor release, since the answer
  shows the two disagree.
- **The handshake is frozen.** The iOS apps read `status` and `release` from `/api/health` and
  `release` from `/api/client-config` before sign-in; the web apps and the CLI read `version`
  from the public `core.server.info`. Every older client decodes these fields, so they never
  change name or type.
- **iOS.** On connect, and when a read on return to the foreground finds a new server release,
  an app whose release doesn't work with the server's shows one alert, "Update Lar on this
  iPhone" or "Update Lar on your server", once for each pair of releases: the app keeps the pair
  it last told about in its own keychain, so a household member who can't update the server
  hears it once, not on every launch. Movies' About and Music's settings footer name both
  releases, with the advice beside them.
- **Web.** A tab compares the release it was built from with the server's, exactly: any
  difference shows one persistent "Lar X is ready" toast with Reload, since a reload always gets
  the build the server serves. The release check never reloads a tab, because it may be
  playing; only a script the new build no longer has reloads it, once, and never while it plays. An
  answer it can't read while the two differ reads "Lar was updated. Reload this page." Each
  settings nav ends with both releases.
- **CLI.** A command that connects reads the server's release beside itself and waits for it at
  most a second once it ends. A server on another minor release adds one line on stderr, a
  sentence with `--human` and `{"warning":{"code","message"}}` otherwise, after the command's
  output and any error. Stdout and the exit code don't change, and a failed read prints nothing.
- **What it can't see.** Same-minor compatibility is a promise the release process keeps, not
  one the code checks: a patch that changes what an older app of its minor release reads breaks
  that app while the connect check stays silent. The unreadable line still names the older side
  then.

## The update check (amended 2026-12-04)

Owners learned of a new release only from GitHub, so installs fell behind (ADS-476). Once a day
the media service now asks GitHub for Lar's latest release and records what it learned in the
core. Admins read it with `core.server.updates.status`, and the account client and the iOS apps
show a newer release with its notes, its upgrade steps, and the pin that moves the install to it:
the `LAR_IMAGE` tag in the image and the flake input in the NixOS module, which each name in
`LAR_INSTALL`.

- **On by default.** Admins turn it off with `core.server.updates.configure`, and
  `LAR_UPDATE_CHECK=false` turns it off for the install. Either hides a release found before.
- **The media service asks, beside its status report.** Its HTTP client, which follows no
  redirect, makes every internet call Lar makes, and Convex stays free of outgoing calls. It is
  no job kind (ADR 0012): one request a day needs no queued row, lease, or cap.
- **The core keeps when it asks next,** so a restart or a crash loop asks nothing extra. It asks
  a day after an answer, six hours after no answer, at a rate limit's reset, and at once on
  another release, which also forgets the release found before.
