# Lar architecture

Lar is one self-hosted product. One server, one Convex database, and one account system serve
a branded client each for movies, music, and photos. Photos are put in from the web client, the
iOS app, and the CLI (ADR 0032). This page describes Lar as built and the rules that hold it
together. The decisions behind it are in [`docs/decisions/`](decisions/), one record per area, each
citing the decision numbers settled with the owner.

`docs/decisions.md` records the concrete choices in the code as it runs now: the core's Convex
project, the server, the SDK, and the clients.

## One product on one server

The owner runs one install for the household. It holds one set of users, and each user sees movies
and music through their own client. Domains are always on. A domain with no libraries runs no
workers, and its crons do no work. Later products such as books get a library `kind`, job
kinds, and a command group. The core has no generic machinery for them (ADR 0002).

The install is one all-in-one image with Convex, the server, and Caddy under s6, on one port and
one address (ADR 0015). Media mounts are read-only. A new install scans them in full.

## Product surfaces

Inspect the workspace folders directly for the current file layout. At the boundary level, the
product spans six surfaces over one backend:

| Surface         | Owners and entry points                                                                                                                                                                        |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Web clients     | `apps/web/account` (`/` and invite, device, reset, guest flows), `apps/web/movies` (`/movies`), `apps/web/music` (`/music`), `apps/web/photos` (`/photos`), across desktop and mobile browsers |
| iOS clients     | `apps/mobile/movies`, `apps/mobile/music`, and `apps/mobile/photos` over `packages/mobile-core`                                                                                                |
| CLI and MCP     | `apps/cli` (`lar` binary and agent skill) and `packages/tools` (MCP servers and `lar call`, ADR 0030), generated from `packages/commands`                                                      |
| Backend         | `packages/platform/convex` (`core`, `movies`, `music`, `photos` in one Convex project) and `apps/media` (`@lar-media/server`: Effect HttpApi, worker pools, ffmpeg)                            |
| Shared libs     | `packages/contracts`, `packages/sdk`, `packages/ui`, `packages/player` (music playback engine and React provider), `packages/photos-core` (photo rules), `packages/config`                     |
| Deploy and docs | `deploy/` (all-in-one image and Compose), `nix/` (NixOS module), and `apps/docs` (public Astro Starlight docs site)                                                                            |

The server keeps its folder, `apps/media`, under the package name `@lar-media/server`. Moving it to
`apps/server` would only rewrite the paths that the Dockerfile, the Nix packages, CI, the scripts,
and the docs name, with no change in behavior.

## Core modules

The core lives in `packages/platform/convex/core`, plus the server code that serves bytes and runs
jobs. Each module is used by every domain. `packages/platform` is the one Convex project: the
server, the clients, and the image use it (ADR 0027), and each worktree's dev stack runs only its
backend (ADR 0028), with its API on base + 2 and its HTTP actions on base + 3.

| Module      | Holds                                                                                                        | ADR        |
| ----------- | ------------------------------------------------------------------------------------------------------------ | ---------- |
| Identity    | Users, usernames, passwords, sessions, API keys, device codes, invites, reset links                          | 0003, 0004 |
| Permissions | Platform roles, credential scopes, the grants table, groups, content restrictions                            | 0005       |
| Devices     | The device registry, personal and shared devices, the picker, locks, unlock codes                            | 0006       |
| Guests      | Guest principals, share links, the admin switch, the guest address, rate limits                              | 0007       |
| Commands    | `packages/commands` and the generator for Convex functions, SDK, CLI, menu, and skill                        | 0009       |
| Tickets     | One signed-URL format for every byte-serving route, with key ids and live revocation                         | 0011       |
| Jobs        | Job kinds, typed payloads, leases, attempts, per-kind caps, batched items, the lease-release cron, `imports` | 0012       |
| Limits      | Pagination by index, counter tables, batched writes                                                          | 0013       |
| Libraries   | Libraries with a `kind`, their folders, the grants that share them, their scan kinds, and their item counts  | 0024       |
| Settings    | The table that marks each setting as synced per user or kept per device                                      | 0019       |
| Downloads   | Who may download, per-device item lists, storage caps, re-sync, expiry on revocation                         | 0019       |
| Together    | Group sessions with join links, roles, join settings, presence, and a shared clock                           | 0017       |
| Connect     | Remote control, loose sync, Chromecast and AirPlay targets, control rules                                    | 0018       |

## Domains

Each domain is a folder in one Convex schema, not a Convex component (ADR 0008). A domain owns its
catalog tables, its scanner callbacks, its share of the command list, and the state it supplies to
group sessions and downloads.

- **Movies** owns titles, files, metadata, trickplay, and the Jellyfin and Plex importer. Its
  clients are `apps/web/movies` and `apps/mobile/movies`.
- **Music** owns tracks, albums, playlists, lyrics, crossfade, gapless playback, and each
  person's listening stats, which Home's personal shelves and mixes read. Its clients are
  `apps/web/music` and `apps/mobile/music`.
- **Photos** owns each person's private vault, the photos in vaults and photo libraries, the count
  of each month, favorites, and albums, which lend the photos in them to the people they are shared
  with. The two files of a Live Photo are one photo. A photo in the trash is deleted for good after
  30 days, or when its owner empties the trash.
  The server scans photo libraries and makes each photo's previews and each video's web copy,
  and takes uploads into vaults over its own routes, each file in chunks or in one request that resumes. Originals and pictures are in
  `PHOTOS_DIR`, which the nightly backup does not hold and which needs a backup of its own. The
  server serves both after asking the core about each request. Its clients are
  `apps/web/photos`, which uploads and manages photos as the CLI does, and `apps/mobile/photos`,
  which shows the timeline, sends photos, and counts the albums. Agents only manage photos (ADR 0032).

Each client searches its own catalog only (ADR 0020), and the movies and music clients run group
sessions for their own domain only (ADR 0017).

## Ownership rules

- **Convex owns product state.** Users, credentials, grants, devices, libraries, catalog rows,
  jobs, settings, downloads, history, and session state live in Convex.
- **Disk owns original media, and it is read-only.** The server reads library files and never
  writes to a media mount.
- **The server owns streams.** Per-device streams, ffmpeg processes, worker pools, and temporary
  segments belong to `@lar-media/server`. One server-wide transcode limit covers every domain, and each
  domain has its own worker caps (ADR 0014).
- **Convex never calls the server.** The server signs in as a service principal with a scoped API
  key and subscribes outward (ADR 0010).
- **Every access check confirms a live session.** A JWT alone is not enough (ADR 0004).
- **Admins manage accounts, not content.** A private resource stays invisible to admins in the
  apps (ADR 0005). A photo vault is its owner's alone: an admin sees and may limit how many
  bytes it takes, and nothing else of it. It and their photo albums are deleted with their account.
- **Clients stay clean.** The SDK core has no Node filesystem or DOM imports. Server and backend
  modules never reach browser bundles.

## One address

The image serves every path from one port.

| Path            | Served by                                                                    |
| --------------- | ---------------------------------------------------------------------------- |
| `/`             | `apps/web/account`                                                           |
| `/invite`       | `apps/web/account`, a join or sign-in invite, its code in the fragment       |
| `/device`       | `apps/web/account`, approving a device code                                  |
| `/reset`        | `apps/web/account`, a one-time reset link, its code in the fragment          |
| `/guest`        | `apps/web/account`, a guest link, its code in the fragment                   |
| `/movies`       | `apps/web/movies`, served by `@lar-media/server`, with no sign-in of its own |
| `/music`        | `apps/web/music`, with no sign-in of its own                                 |
| `/photos`       | `apps/web/photos`, with no sign-in of its own                                |
| `/convex`       | the core's Convex backend, the only one                                      |
| `/api`          | `@lar-media/server`, its HttpApi routes                                      |
| `/media`        | `@lar-media/server`, byte-serving routes that take a ticket                  |
| `/artwork`      | `@lar-media/server`, artwork by sealed key and a shareable ticket            |
| `/photos/image` | `@lar-media/server`, photos' files by their seals and a personal pass        |

`/movies` uses the browser's one session, which the account client at `/` keeps, and sends a
signed-out browser to `/` to sign in (ADR 0020). `/music` serves the music client on the same
session, its player playing the core's queue with tickets (ADR 0020).

The account, movies, music, and photos web apps send bounded error reports with their in-memory session
token and `fetch`'s `keepalive`. This lets a report start without waiting for browser storage and
finish after navigation or tab closure. Delivery depends on an available session, network access,
and space in the browser's shared 64 KiB keepalive budget. Reports are ephemeral, including when
the browser process is terminated.

Guest links open at the install's guest address, `LAR_GUEST_URL`, which may face the internet,
as through Tailscale Funnel. There the same port serves guest links and nothing else: the guest
pages, a guest's sign-in and playback, and the streams a link names (ADR 0007).

## Decision records

Each row is an ADR in force, under its own title. ADR 0027 supersedes ADR 0026 and ADR 0028
supersedes ADR 0023; both superseded records stay in [`docs/decisions/`](decisions/). ADR 0030
supersedes ADR 0021's rejection of an MCP server, and the rest of ADR 0021 stands.

| ADR                                                                                 | Decision                                                                       | D-numbers                                   |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------- |
| [0001](decisions/0001-one-repo-named-media.md)                                      | Merge both products into one repo named [media]                                | D08, D09, D10                               |
| [0002](decisions/0002-build-a-new-core-and-start-fresh.md)                          | Build a new platform core and start from a fresh install                       | D01 to D07                                  |
| [0003](decisions/0003-users-sign-in-with-username-and-password.md)                  | Make every account a user who signs in with a username and password            | D12, D13, D15                               |
| [0004](decisions/0004-convex-auth-v1-behind-an-interface.md)                        | Use Convex Auth v1 behind a thin interface and check every session live        | D14                                         |
| [0005](decisions/0005-four-permission-layers-and-kids.md)                           | Check access in four layers and make kids restricted users                     | D16, D17                                    |
| [0006](decisions/0006-device-registry-and-shared-device-locks.md)                   | Register every device and lock adult tiles on shared devices                   | D18, D19, D48                               |
| [0007](decisions/0007-guest-links-on-the-home-network.md)                           | Build guests into identity and keep v1 on the home network or Tailscale        | D20, D21                                    |
| [0008](decisions/0008-domains-are-folders-in-one-schema.md)                         | Keep each domain as a folder in one Convex schema                              | D22                                         |
| [0009](decisions/0009-command-list-generates-every-entry-point.md)                  | Declare each action once and generate its Convex function and clients          | D23                                         |
| [0010](decisions/0010-effect-httpapi-server-with-a-service-principal.md)            | Serve HTTP with Effect HttpApi and sign the server in as a service principal   | D24, D25                                    |
| [0011](decisions/0011-one-ticket-format-for-every-byte.md)                          | Use one signed ticket format for every route that serves bytes                 | D26, D46                                    |
| [0012](decisions/0012-one-job-framework.md)                                         | Run all background work through one job framework in the core                  | D27                                         |
| [0013](decisions/0013-stay-inside-convex-per-call-limits.md)                        | Keep SQLite and build every list to stay inside Convex's per-call limits       | D28                                         |
| [0014](decisions/0014-one-server-process-with-per-domain-budgets.md)                | Run one server process with per-domain worker caps and one transcode limit     | D29                                         |
| [0015](decisions/0015-all-in-one-image-on-one-address.md)                           | Ship one all-in-one image on one address, with the account client at the root  | D30, D31                                    |
| [0016](decisions/0016-one-config-shape-and-aligned-versions.md)                     | Use one config shape and align dependency versions                             | D32, D33                                    |
| [0017](decisions/0017-one-group-session-feature.md)                                 | Build group sessions once in the core and let each domain supply its state     | D34                                         |
| [0018](decisions/0018-connect-remote-control-and-casting.md)                        | Put remote control and casting in the core and keep third-party support small  | D35, D44                                    |
| [0019](decisions/0019-synced-settings-and-core-downloads.md)                        | Mark which settings sync per user and run downloads as a core service          | D36, D37                                    |
| [0020](decisions/0020-branded-clients-with-one-sign-in.md)                          | Ship a branded client per product on a shared base, with one sign-in           | D38, D39, D40, D48, D59, D64                |
| [0021](decisions/0021-one-cli-and-one-agent-skill.md)                               | Ship one `media` CLI and one agent skill with a reference per domain           | D41                                         |
| [0022](decisions/0022-agent-workflow-tracking-and-copyleft.md)                      | Keep movies' agent workflow, a private tracker, and a merged copyleft list     | D11, D42, D43, D80                          |
| [0024](decisions/0024-libraries-folders-and-scans.md)                               | Libraries have a kind, their own folders, grants, and one scan kind per domain | D01, D02, D16, D17, D28, D29, D50           |
| [0025](decisions/0025-convex-http-actions-stay-inside-the-install.md)               | Keep Convex's HTTP actions inside the install, off the public address          | D30, D45                                    |
| [0027](decisions/0027-run-one-convex-backend-the-cores-in-the-image.md)             | Run one Convex backend, the core's, in the image                               | D03, D30, D32, D49, D50, D52, D54, D58, D62 |
| [0028](decisions/0028-one-convex-project-and-one-dev-backend.md)                    | One Convex project, and one backend in each dev stack                          | D04, D14, D22, D49                          |
| [0029](decisions/0029-the-nixos-module-uses-media-names-beside-the-old-installs.md) | The NixOS module uses media names, so it runs beside the old installs          | D03, D58, D69                               |
| [0030](decisions/0030-agents-reach-every-command-over-mcp.md)                       | Agents reach every command over MCP, as the person who connects them           | ADS-477, ADS-357                            |
| [0031](decisions/0031-local-playback-segments.md)                                   | Detect playback segments on the server for each cut                            | Owner, 2026-12-18                           |
| [0032](decisions/0032-photos-live-in-a-vault-or-a-library.md)                       | Keep each person's photos in a private vault, beside read-only photo libraries | Owner, 2026-12-25                           |

D65, D67, D68, D70, D71, D72, D75, D76, and D77 decide how agents work on the repo and the owner's
host, not how Lar works, so no ADR cites them. They are in the decisions register.

## Open

These stay open. Each gets an ADR when it is settled. The work left to
build is in the private issue tracker, `lmdevv/lar-internal`.

- **Per-user personalization.** The register settles which settings sync per user and which stay
  per device (ADR 0019). It does not settle personalization beyond that list.
- **The exact shared UI split.** Each client has its own look on a shared shadcn base and type
  scale (ADR 0020). `packages/ui` holds the helpers both web clients share. Which other components
  belong there is open.

## Facts behind the core's helpers

Two measurements shaped the core's helpers:

- A counter kept in one row lost increments under load. With 20 concurrent increments, Convex
  gave up retrying about once in ten runs (3 failures in 30) with
  `OptimisticConcurrencyControlFailure`. `core/lib/counters.ts` spreads each counter over 16 shard
  rows. The core's stack suite then passed 30 runs out of 30, 50 more races of 20 concurrent
  increments all ended at 20, and 20 increments landed on 12 to 16 shards.
- `paginate` reads no more rows than it returns. On the dev stack, a 100-row page read 100
  documents, and a request for 50,000 rows returned 1,000 rows after reading 1,000. A version
  that collects the whole range and slices it read 250 documents for a 25-row page, and 1,500 for
  a 1,000-row page, and failed both of the core's read tests. Convex fails a page whose
  `maximumRowsRead` or `maximumBytesRead` is not a whole number of at least 1 (0, -1, and 0.5
  each failed) and reads a NaN or infinite one as no limit, so `paginate` bounds both first. It
  ignores both on a page reloaded up to its `endCursor`: such a page read 5,000 rows, and one of
  20,000 rows ran out of time.
