<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/lar.svg">
    <img src="brand/lar-flat-ink.svg" alt="Lar" width="96">
  </picture>
</p>

# Lar

**Your own streaming service.**

Lar is your own streaming service. It puts your movies, TV and music on a machine you own, with an
app for everyone in the house and one sign-in for all of it. No monthly bill, nothing pulled from
your library, and nobody watching what you watch. Free and open source.

Lar Movies carries movies and TV at `/movies` and Lar Music carries music at `/music`, over one
database and one account system. The whole family can watch or listen together at the same
second, a Jellyfin or Plex install moves over with its watch history, and a command line does
everything the apps can, for people and agents.

## Stack

- Convex (self-hosted) for product state, auth, and live sync
- A Node + Effect HttpApi media service for scanning, direct play, HLS remux, and Intel QSV
  transcoding with ffmpeg; it also serves the web app
- A Vite + React + TanStack Router web app
- An Effect SDK and CLI with an agent skill
- Docker Compose or a NixOS module

## Install

[docs/homelab.md](docs/homelab.md) walks through a homelab install end to end: Compose or NixOS,
Tailscale and a Caddy reverse proxy, GPU passthrough, where data lives, backups, and upgrading.
[docs/fresh-install.md](docs/fresh-install.md) has the exact steps for a first install from a
release tag beside other installs, from the owner account to the first scan and a play.

### Docker Compose

```sh
git clone https://github.com/lmdevv/lar && cd lar
git checkout "$(git describe --tags --abbrev=0 --exclude '*-*')"   # latest stable release, = :latest
cd deploy/compose
cp .env.example .env    # set LAR_LIBRARY, LAR_BASE_URL, and PUID/PGID
docker compose up -d
```

Open `LAR_BASE_URL` (default `http://localhost:8080`), create the owner account (the first
account is the owner), and add your libraries under Admin, Libraries, each with one kind, such as
`/media/library/Movies` of kind Movies and `/media/library/Music` of kind Music. The same sign-in
opens movies at `LAR_BASE_URL/movies` and music at `LAR_BASE_URL/music`.

- The image (`ghcr.io/lmdevv/lar`, amd64 and arm64) runs the core's Convex backend, the
  media service, and the web clients behind Caddy on one port, with the `lar` CLI and ffmpeg. Compose runs `:latest`, the newest release; pin `:X.Y` or `:X.Y.Z`, or
  follow `:main` for the edge. `docker compose build` builds it from source instead.
- Idle, with an empty library, the image uses about 190 MiB. It runs the media service without
  source maps, so stack traces in its log point at the bundle (`dist/main.js`), not at `src/`
  ([ADR 0027](docs/decisions/0027-run-one-convex-backend-the-cores-in-the-image.md#idle-memory)).
- Each start deploys the core's functions and configures its deployment, and the first start
  gives the media service its own key on the core; secrets are generated inside Convex and the
  data volume, never written to `.env`.
- The media service runs as `PUID:PGID`, which must be able to read the library. Libraries mount
  read-only; add one line per folder under `volumes:` in `compose.yaml`.
- For Intel Quick Sync, run `docker compose -f compose.yaml -f compose.qsv.yaml up -d`.
  For VA-API on Intel or AMD, use `-f compose.vaapi.yaml`. For NVIDIA, use
  `-f compose.nvenc.yaml` with the NVIDIA Container Toolkit. See
  [GPU transcoding](docs/homelab.md#gpu-transcoding).
- Upgrade with the checkout at the new release tag, then `docker compose pull && docker compose
  up -d`; each upgrade backs up first ([docs/operations.md](docs/operations.md#upgrading)). An
  install from 0.11 or earlier takes some steps once first
  ([From 0.11 or earlier](docs/operations.md#from-011-or-earlier)).
- A local OpenTelemetry collector: `docker compose --profile telemetry up -d` with
  `OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318`.

### NixOS

```nix
# flake.nix
inputs.lar.url = "github:lmdevv/lar";

# configuration.nix, with inputs.lar.nixosModules.default in modules
services.lar = {
  enable = true;
  libraryDirs = [ "/srv/media/movies" "/srv/media/shows" "/srv/media/music" ];
  listenAddress = "100.64.0.1";                       # the host's Tailscale address
  publicUrl = "http://nas.tailnet.ts.net:8080";
  hardwareAcceleration = "qsv";                       # Intel Gen12+ iGPU or Arc
  environmentFile = "/run/secrets/media.env";         # OMDB_API_KEY=...; agenix or sops-nix
};
```

The core's Convex backend runs as a pinned OCI container; the media service runs natively as the
sandboxed `lar-server` systemd unit, built from this repository
(`nix build github:lmdevv/lar#lar`). Caddy serves all of them on one port with the image's
routes. Library folders are read-only to the media service, and `openFirewall` is off by default.
Every unit, user, and folder the module makes has a `lar` name
([docs/fresh-install.md](docs/fresh-install.md)).

## Configuration

Compose reads these names from `deploy/compose/.env` (see `.env.example`); empty means the
default. The NixOS options are in brackets.

| Name                          | Meaning                                                                                                |
| ----------------------------- | ------------------------------------------------------------------------------------------------------ |
| `LAR_LIBRARY`                 | Host folder mounted read-only at `/media/library` (`libraryDirs`)                                      |
| `LAR_BASE_URL`                | The one public URL of the web clients, Convex, and streams (`publicUrl`)                               |
| `LAR_GUEST_URL`               | Public address that serves guest links and nothing else, none by default (`guestUrl`)                  |
| `LAR_BIND`                    | Address the port listens on, `127.0.0.1` by default (`listenAddress`)                                  |
| `LAR_PORT`                    | Port of the whole product, 8080 (`port`)                                                               |
| `LAR_TRUSTED_PROXIES`         | CIDRs of proxies in front whose `X-Forwarded-For` names the client, none by default (`trustedProxies`) |
| `PUID`, `PGID`                | User and group of the media service, 1000 (`user`, `group`)                                            |
| `LAR_IMAGE`, `TZ`             | Image to run, `ghcr.io/lmdevv/lar:latest`; time zone, UTC                                              |
| `OPENSUBTITLES`               | Set to `off` to disable provider requests. Saved subtitles still play (`openSubtitles.enable`)         |
| `OPENSUBTITLES_API_KEY`       | Optional override for Lar's built-in OpenSubtitles key (`openSubtitles.apiKeyFile`)                    |
| `TMDB`                        | Metadata and artwork from TMDB, `on` or `off`, `on`, with a built-in key (`tmdb.enable`)               |
| `TMDB_API_KEY`                | TMDB key or read token to use instead of the built-in key (`tmdbApiKeyFile`)                           |
| `OMDB_API_KEY`                | OMDb key for IMDb, RT, and Metacritic scores (`omdbApiKeyFile`)                                        |
| `LIBRARY_ROOTS`               | Approved library folders in the container, `/media` (from `libraryDirs`)                               |
| `HARDWARE_ACCELERATION`       | `auto`, `qsv`, `vaapi`, `nvenc`, or `none`, `auto` (`hardwareAcceleration`)                            |
| `QSV_DEVICE`                  | Render node for Quick Sync, `/dev/dri/renderD128` (`qsvDevice`)                                        |
| `CUDA_DEVICE`                 | NVIDIA GPU index in PCI bus order or full GPU UUID, `0` (`cudaDevice`)                                 |
| `VAAPI_DEVICE`                | Render node for VA-API, `/dev/dri/renderD128` (`vaapiDevice`)                                          |
| `LIBVA_DRIVER_NAME`           | VA-API driver, such as `iHD`; detected when empty (`extraEnvironment`)                                 |
| `MAX_CONCURRENT_TRANSCODES`   | Simultaneous transcodes, 3 (`maxConcurrentTranscodes`)                                                 |
| `MAX_CONCURRENT_REMUXES`      | Simultaneous remux and audio-only streams, 10 (`maxConcurrentRemuxes`)                                 |
| `STREAM_IDLE_SECONDS`         | A quiet stream's encoder stops after this, 60 (`streamIdleSeconds`)                                    |
| `STREAM_BUFFER_AHEAD_SECONDS` | How far ffmpeg runs ahead of the player, 120 (`streamBufferAheadSeconds`)                              |
| `MIN_FREE_TRANSCODE_MB`       | Free space the transcode folder keeps, 2048 MiB (`minFreeTranscodeMb`)                                 |
| `LIBRARY_RECONCILE_MINUTES`   | Full library reconciliation interval, 360 (`libraryReconcileMinutes`)                                  |
| `TRICKPLAY`                   | Scrub thumbnails, `on` or `off`, `on` (`trickplay.enable`)                                             |
| `TRICKPLAY_INTERVAL_SECONDS`  | Seconds between scrub thumbnails, 10 (`trickplay.intervalSeconds`)                                     |
| `TRICKPLAY_CONCURRENCY`       | Files given thumbnails at once, 1 (`trickplay.concurrency`)                                            |
| `LIBRARY_WATCH`               | `auto`, `events`, or `poll`; `auto` polls network shares (`libraryWatch`)                              |
| `LIBRARY_POLL_SECONDS`        | Seconds between polls of a share, 60 (`libraryPollSeconds`)                                            |
| `PROBE_TIMEOUT_SECONDS`       | Longest probe or artwork resize, 60 (`probeTimeoutSeconds`)                                            |
| `FILE_SCAN_TIMEOUT_SECONDS`   | Longest whole-file scan, 900 (`fileScanTimeoutSeconds`)                                                |
| `CACHE_MAX_MB`                | Size the caches, music transcodes included, are pruned to, 2048 MiB (`cacheMaxMb`)                     |
| `BACKUP_RETENTION_DAYS`       | Days of nightly backups kept, 14 (`backupRetentionDays`)                                               |
| `LOG_LEVEL`                   | Least severe level logged and retained, `info` (`logLevel`)                                            |
| `LOG_RETENTION_DAYS`          | Days the retained logs are kept, 14 (`logRetentionDays`)                                               |
| `LOG_MAX_MB`                  | Size the retained logs never pass, 512 MiB, at least 8 (`logMaxMb`)                                    |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Optional OTLP/HTTP collector for traces and logs (`otlpEndpoint`)                                      |
| `LRCLIB_URL`                  | Where music looks up lyrics, `https://lrclib.net` (`lrclibUrl`)                                        |
| `LAR_UPDATE_CHECK`            | Ask GitHub once a day for a newer Lar release, `true` or `false`, `true` (`updateCheck.enable`)        |

On NixOS, `environmentFile` adds secrets (such as `OMDB_API_KEY`) from a root-only file and
`extraEnvironment` sets anything else. The image and the NixOS module connect the media service
to the core themselves (`CONVEX_URL`, `CONVEX_PUBLIC_URL`, `LAR_SERVICE_API_KEY`,
`LAR_TICKET_KEYS`, `CONVEX_SELF_HOSTED_ADMIN_KEY`, `CONVEX_BACKEND_DIR`); the media service's
own settings are listed in `apps/media/README.md`.

## Demo library

No films of your own yet, or want to see every feature at once? Build a library of free Creative
Commons films and shows:

```sh
scripts/demo-library.sh --dir ~/movies-demo                 # about 3 GB
scripts/demo-library.sh --dir ~/movies-demo --set minimal   # about 0.6 GB
scripts/demo-library.sh --dir ~/movies-demo --set full      # about 6 GB, adds Pioneer One
scripts/demo-library.sh --dir ~/hdr-demo --set hdr          # about 0.75 GB, Sol Levante alone
```

It needs `curl`, `ffmpeg`, and `unzip`, plus `spumux` from dvdauthor for the image subtitle, and
for the hdr set an ffmpeg with zimg, libx265, and SVT-AV1 (`nix develop` has all of them). Add
`~/movies-demo/Movies` as a movies library and `~/movies-demo/Shows` as a shows library (with
Compose, point `LAR_LIBRARY` at `~/movies-demo`). The hdr set makes only `~/hdr-demo/Movies`.

- **Movies:** Big Buck Bunny, Elephants Dream, Sintel, Tears of Steel (with subtitles in 20
  languages), and Cosmos Laundromat. **Shows:** Caminandes (VP8 and Vorbis in Ogg, so it is always
  transcoded) and, in the full set, the six episodes of Pioneer One.
- **[movies] Feature Test:** the first five minutes of Sintel in four versions of one title:
  direct play with chapters and sidecar subtitles, HDR10 HEVC for tone mapping, AC3 5.1 plus
  stereo with ten text subtitles and an image (VobSub) subtitle, and an interlaced PAL MPEG-2
  "DVD rip".
- **Sol Levante,** in the hdr set on its own: Netflix's anime short in real HDR10, as 4K HEVC
  Main 10 with E-AC-3 5.1 and 1080p AV1 10-bit, encoded from its 37 GB HDR10 master, which the
  set downloads and keeps in its cache.
- Every title has a Kodi-style NFO with IMDb and TMDB IDs, cast and crew, genres, and studios,
  so it matches with `TMDB=off`, and local posters and backgrounds taken from the film.
  Credits and licenses are written to `CREDITS.md` in the library folder.

The full set and the hdr set also ship, with five Creative Commons albums under `Music`, as a
data-only image, `ghcr.io/lmdevv/media-demo-library:v2`, so a Compose install can mount it with
no download script: `docker compose -f compose.yaml -f compose.demo.yaml up -d` in
`deploy/compose`, then add `/media/library/Movies` and `/media/library/Shows`. [docs/demo-library.md](docs/demo-library.md)
covers what it holds, building it, and its credits.

## Remote access

Keep the port off the internet. For use away from home, join the host to a Tailscale tailnet and
bind to its Tailscale address (`LAR_BIND` / `listenAddress`), or keep the localhost default and
use `tailscale serve`. The port speaks plain HTTP, and every browser and CLI must reach it.

## Backups and restore

Every night at 03:00 UTC the media service exports the core's whole database, file storage
included, to the backup folder (`/data/core/backups` in the `lar-data` volume, or `backupDir`,
`dataDir/core/backups` by default, on NixOS) and keeps 14 days. Each upgrade also backs up there
before it deploys. Back up and restore from Admin → Backups at `LAR_BASE_URL`; after a restore
everyone signs in again.

**The backup does not cover photos.** Lar keeps the photos people put in it, and the previews it
makes, in `/data/server/media/photos` in the `lar-data` volume (`photosDir`, `dataDir/server/photos`
by default, on NixOS). Back that folder up yourself: photos people upload exist nowhere else in Lar.

Archives hold password hashes; store copies as carefully as the server. See
[docs/operations.md](docs/operations.md) for restoring onto a new machine or without the media
service.

## CLI

`lar` runs everything the app can, for people and agents. Each release ships it with the same
version as the server.

| Where                       | Install                                                                                    |
| --------------------------- | ------------------------------------------------------------------------------------------ |
| The Compose server          | In the image: `docker compose exec lar lar auth login --username <name>`                   |
| The NixOS server            | Installed by `services.lar`, pointed at the server                                         |
| Anywhere with Node 22+      | `npm install -g @lmdevv/lar`                                                               |
| Linux or macOS without Node | `lar-<os>-<arch>` from the [latest release](https://github.com/lmdevv/lar/releases/latest) |
| Another NixOS machine       | `nixosModules.cli` with `programs.lar` (below)                                             |
| Home Manager (Linux, macOS) | `homeManagerModules.lar` with `programs.lar` (below)                                       |
| Nix, once                   | `nix run github:lmdevv/lar -- --help`                                                      |

```sh
lar auth login --server http://nas.tailnet.ts.net:8080/convex --username lucia
lar movies titles search --query alien
lar movies play start --title-id <id>   # a stream ticket for this session
lar movies titles home --human
```

The release binaries cover Linux on x64 and arm64 and macOS on Apple silicon. Download one with
`curl`, check it, and put it on your `PATH` (`lar-darwin-arm64` and `shasum -a 256 -c` on a
Mac):

```sh
curl -fLO https://github.com/lmdevv/lar/releases/latest/download/lar-linux-x64
curl -fLO https://github.com/lmdevv/lar/releases/latest/download/SHA256SUMS
grep lar-linux-x64 SHA256SUMS | sha256sum -c
mkdir -p ~/.local/bin && install -m 755 lar-linux-x64 ~/.local/bin/lar
```

The macOS binary is signed ad hoc, not notarized. macOS quarantines a file downloaded in a
browser, and Gatekeeper then refuses to run it; `curl` does not quarantine, or clear it with
`xattr -d com.apple.quarantine lar-darwin-arm64`.

`lar auth login --server <url>` signs in once, with the install's address plus `/convex` as
the server, such as `http://nas.tailnet.ts.net:8080/convex`, and every command uses that one
session. The CLI reaches the media server at that address without `/convex`; `LAR_SERVER_URL`
(or `auth login --media-url`) names it when it is elsewhere. The stream URL `lar movies stream`
prints is always the server's public one (`LAR_BASE_URL`), so a player on another machine can
open it.

In the Compose image, `LAR_CORE_URL` and `LAR_SERVER_URL` point at that stack from inside the
container. `docker compose exec lar lar` runs as root, so its login in the `lar-data` volume
(`/data/server/config`) is readable by root only, and stays across upgrades. On NixOS,
`services.lar` sets both variables for every user, so `lar auth login` needs no `--server`;
`programs.lar.enable = false` leaves the CLI out. Another NixOS machine, or Home Manager on
Linux or macOS, sets the two URLs itself:

```nix
# NixOS: inputs.lar.nixosModules.cli in the system's modules.
# Home Manager: inputs.lar.homeManagerModules.lar in home-manager's modules.
programs.lar = {
  enable = true;
  convexUrl = "http://nas.tailnet.ts.net:8080/convex";
  mediaUrl = "http://nas.tailnet.ts.net:8080";
  # It builds with your nixpkgs; on an older one, use the flake's own build:
  # package = inputs.lar.packages.${pkgs.stdenv.hostPlatform.system}.cli;
};
```

The variables win over a login's stored server: while `LAR_CORE_URL` names another server, a
profile saved for a different one stays unused, whatever `--profile` says. To use that profile,
clear both for the command: `LAR_CORE_URL= LAR_SERVER_URL= lar auth sessions current`. The
NixOS modules set them for every user on the machine. Home Manager sets them in
`home.sessionVariables`, which only shells Home Manager configures load: on macOS, enable
`programs.zsh` (or your shell) in Home Manager, or pass `--server` and `--media-url` to
`lar auth login` instead.

No install stores a credential: each user runs `lar auth login` once, or sets
`LAR_CORE_API_KEY`. Output is JSON by default. Agents get an API key from the account page and
follow [apps/cli/skills/lar/SKILL.md](apps/cli/skills/lar/SKILL.md), which loads one generated
reference per domain, or connect over MCP (below). In a checkout, `pnpm --filter @lmdevv/lar build` writes
`apps/cli/dist/lar.js`.

`lar --help` lists the `auth`, `admin`, `movies`, and `music` groups, then `lar logs` and
`lar diagnostics` for troubleshooting playback.
`lar admin reset-password [<username>]` sets a new password from the server host with the
core's admin key (`--env-file`, or `LAR_CORE_URL` and `LAR_CORE_ADMIN_KEY`). In the image,
`docker compose exec lar lar admin reset-password <username>` derives the key itself.

### Script with the SDK

Run one command with `lar call music.library.search --json '{"query":"rain","limit":10}'`.
For multiple calls, install `@lmdevv/lar` in your project and import `withLar` from
`@lmdevv/lar/sdk`. Its Promise API is a preview until v1.x. One callback reuses the CLI’s
saved sign-in or signs in once with an API key. The [scripting guide](https://lar-docs.lmdev.workers.dev/agents/#write-a-script-with-claude-code-or-codex)
builds a playlist from search results.

### Agents over MCP

Open **Agents** at `/agents` and choose your client. For local setup, choose **This computer**,
select **Copy setup prompt** and paste it into your coding agent. Confirm the device code and
permissions in Lar. Expand **Manual setup** to run the commands yourself. The
[agent guide](https://lar-docs.lmdev.workers.dev/agents/) covers sign-in, testing and revocation.

`lar mcp` serves every command as an MCP tool on stdin and stdout, for an agent that starts it as
a local MCP server ([ADR 0030](docs/decisions/0030-agents-reach-every-command-over-mcp.md)),
except commands that enable internet access or handle OAuth consent. A
tool is a command with its dots as underscores, such as `music_playlists_create`; it takes the
arguments `lar commands` describes and answers what `lar call` prints. It runs as your
`lar auth login`, or as `LAR_CORE_API_KEY`, which signs in once for as long as it runs, and lists
only the tools that session's scopes reach. Give an agent its own API key with only the scopes it
needs. Edits and deletes are marked destructive, so the agent's client asks before them by its own
rules. The account page's Agents screen (`/agents`) gives the lines below for your server and
agent. You can also create a manual key there.

Claude Code:

```sh
claude mcp add --scope user lar -- lar mcp
# or as an API key, with no login:
claude mcp add --scope user lar -e LAR_CORE_URL=http://nas.tailnet.ts.net:8080/convex \
  -e LAR_CORE_API_KEY=mk_your_key -- lar mcp
```

Codex:

```sh
codex mcp add lar -- lar mcp
# or as an API key, with no login:
codex mcp add lar --env LAR_CORE_URL=http://nas.tailnet.ts.net:8080/convex \
  --env LAR_CORE_API_KEY=mk_your_key -- lar mcp
```

`claude mcp get lar` and `codex mcp get lar` show what was added. Both clients keep the key in
their own config file, so set it only on a machine you trust with it.

#### Over HTTP: `/mcp`

The media service serves the same tools at `/mcp` on the household's address (at the guest
address, a restore and the three imports are not tools), over MCP's
Streamable HTTP (`POST` and `DELETE`; it offers no `GET` stream), for an agent on another machine
or one that only speaks HTTP, such as Executor.

**Connect Executor Local with browser sign-in**

1. Open **Agents** in Lar at the household address configured as `LAR_BASE_URL`. Choose **Executor** → **Executor Local**.
2. In Executor, choose **Add app** and **From an MCP server**. Enter a name and paste the
   household URL, such as `http://nas.tailnet.ts.net:8080/mcp`. Select **Add app**.
3. Choose **Connect new account** and start the connection. Sign in to Lar if prompted.
4. Check the callback address, choose the permissions and expiration, and select **Approve**.
   Executor can now list and call the tools those permissions allow.

Both your browser and Executor must be able to reach the household address. Other MCP clients
that support OAuth discovery, dynamic registration, and S256 PKCE can use the same URL.
To end access, open **API keys** in Lar and select **Revoke** beside the connection.
Connections expire after 30 days without a token refresh or at the expiry you chose, whichever comes first.

**Connect Claude Code or Codex with browser sign-in**

Choose **Home or tailnet** in Lar. For Claude Code, add the server and open `/mcp` to sign in.
For Codex, add the server and run `codex mcp login lar` if sign-in does not start.

```sh
# Claude Code
claude mcp add --scope user --transport http lar http://nas.tailnet.ts.net:8080/mcp

# Codex
codex mcp add lar --url http://nas.tailnet.ts.net:8080/mcp
```

**Connect with a manual key**

For a client that sends a bearer header, make a key with just the scopes the agent needs.
Sign in with your password to create it. Lar shows the key once.

```sh
lar auth api-keys create --name claude-music --scopes music:read,music:play,music:edit
```

`lar auth api-keys list` shows your keys, and `lar auth api-keys revoke <key-id>` ends one: the
agent's next request gets 401.

Claude Code:

```sh
claude mcp add --scope user --transport http lar http://nas.tailnet.ts.net:8080/mcp \
  --header "Authorization: Bearer mk_your_key"
```

Codex reads the key from an environment variable, which must be set where Codex starts:

```sh
codex mcp add lar --url http://nas.tailnet.ts.net:8080/mcp --bearer-token-env-var LAR_MCP_KEY
export LAR_MCP_KEY=mk_your_key
```

Codex asks before it runs a tool that changes something. `codex exec` cannot ask, so it refuses
those tools unless the server's tools are approved up front, with
`-c mcp_servers.lar.default_tools_approval_mode="approve"` or that line under `[mcp_servers.lar]`
in `~/.codex/config.toml`; the key's scopes still bound what they can do.

**Connect Executor Cloud with an API key**

Follow [From the internet](#from-the-internet) to enable agent access. In Lar, choose **Agents**
→ **Executor** → **Executor Cloud**. Select **Copy setup prompt** and paste it into an agent that
can manage Executor apps. The prompt includes the public MCP URL and no credentials. Give the
key only to Executor’s secure account form. The app sends `Authorization: Bearer <key>` to that
URL. Browser sign-in is available only on the household address.

A browser page may call `/mcp` only from the household's own address (`LAR_BASE_URL`). The server
signs each key in to the core once, on its first request, and keeps that session for about an hour
after the key's last request, for at most 32 keys and 8 per person; each key keeps its 16 most
recently used MCP sessions. A client whose session ended gets 404 and opens a new one, as MCP
clients do. A tool call that has not answered after 10 minutes ends with a failed result whose code
is `timeout`.

#### From the internet

`/mcp` is off on the public address until an admin turns it on, and then works only with keys
switched to it; until then the guest address and Tailscale Funnel answer 404 there, and an agent
away from home reaches `/mcp` over the tailnet. To let a hosted agent in:

1. Give the server a guest address (`LAR_GUEST_URL`) and publish it, as through Tailscale Funnel
   ([docs/homelab.md](docs/homelab.md)). Behind Funnel or another proxy, add the proxy to
   `LAR_TRUSTED_PROXIES` so each client gets its own sign-in budget; otherwise all of them share
   one.
2. An admin turns on **Allow agents from the internet** under Admin, Guests, or runs
   `lar admin agents configure --internet`. The page shows the MCP address.
3. Switch the agent's key to the internet: **From the internet** on the key form, on API keys or
   Connect an agent, which makes the key and then switches it, or on the key's row on API keys, or
   `lar auth api-keys set-internet <key-id> --internet`. No agent can do either step through its
   MCP tools; they take a person.

The agent connects to `<guest address>/mcp`, such as `https://lar.example.ts.net/mcp`, with the
header `Authorization: Bearer <key>`. The Executor Cloud prompt includes only the public URL.
Manual setup for Executor Local and Other shows the Internet URL separately once the key
created on that page works from the internet.

Such a key can do everything its scopes allow from anywhere, apart from restoring a backup and
importing, which are tools only at home, so give it only the scopes the agent needs. Turning the
setting or the key's switch off stops it on its next request, while the key keeps working at home.
Turning the setting off switches every key off: turned on again, each key works from the internet
only once its owner switches it on again. [docs/security.md](docs/security.md) has the limits.

## iOS apps

`apps/mobile/movies` is the movies iPhone app: Expo, Expo Router, and Uniwind over the platform SDK
and `@lar-media/mobile-core`. People type the server's address; the app reads where the core lives
from the server and signs in through it. Building and running it is in
[apps/mobile/movies/README.md](apps/mobile/movies/README.md).

`apps/mobile/photos` is Lar Photos for iPhone and iPad, built the same way. A phone signed in to one
Lar app opens the others signed in. It has the person's Photos and Albums tabs, which count what
they have, and their account. [apps/mobile/photos/README.md](apps/mobile/photos/README.md) has the
rest.

## Telemetry

No analytics. Once a day the server asks GitHub for Lar's newest release, so admins know when to
update; `LAR_UPDATE_CHECK=false` or a switch on the account client's Server page turns that off.
Logs are JSON lines with tokens, keys, and passwords redacted; traces and logs go to your own OTLP
collector only when you set one. Details in [docs/operations.md](docs/operations.md).

## Development

```sh
nix develop                  # Node 24, pnpm, ffmpeg-full
pnpm install
scripts/dev-stack.sh up      # Convex backends for this worktree
pnpm dev                     # web on :3001 and Convex dev
pnpm typecheck && pnpm lint && pnpm fmt:check && pnpm test
scripts/stack-e2e.sh         # build the image and test the packaged install
nix flake check              # build the Nix package and evaluate the NixOS module
```

See `AGENTS.md` for the layout, rules, and checks, and `docs/` for decisions and operations.

## License

Lar is MIT-licensed. The self-hosted Convex backend it runs (`ghcr.io/convex/convex-backend`)
is FSL-1.1-Apache-2.0: each release converts to Apache-2.0 two years after it ships. The image
includes Debian's ffmpeg (LGPL/GPL) and the non-free build of Intel's media driver, whose
encoding kernels are proprietary; the NixOS module uses nixpkgs `ffmpeg-full`.
