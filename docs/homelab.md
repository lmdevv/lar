# Homelab install

Lar on one box at home, with Docker Compose or NixOS, in about ten minutes. It runs the
core's self-hosted Convex backend and the media service, which also serves the movies client,
behind Caddy on one port (8080), which also serves the account and music clients. The account
client is at `/`, movies at `/movies`, music at `/music`, and the Convex backend at `/convex`.
Browsers and the CLI talk only to that port.
`docs/operations.md` explains what happens at startup, backups and restores, and telemetry in more
depth. [fresh-install.md](fresh-install.md) has the exact steps for a first install from a release
tag beside other installs, on a port and data folder of its own.

## Before you start

- A Linux host with your library on a local disk or a NAS mount. The library is mounted
  read-only; Lar never writes to it.
- 2 GB of RAM for the services, plus a few GB of fast disk for transcoding.
- Decide how people reach it: only this machine (the default), your tailnet (recommended, below),
  or a reverse proxy with TLS on your LAN. Never put the port on the internet.

## Docker Compose

```sh
git clone https://github.com/lmdevv/lar && cd lar
git checkout "$(git describe --tags --abbrev=0 --exclude '*-*')"   # latest stable release, = :latest
cd deploy/compose
cp .env.example .env
```

Edit `.env`:

```sh
LAR_LIBRARY=/srv/media                 # host folder with your movies, shows, and music
LAR_BASE_URL=http://nas.tailnet.ts.net:8080
LAR_BIND=100.64.0.1                    # the host's Tailscale address (`tailscale ip -4`)
PUID=1000                               # a user that can read LAR_LIBRARY (`id -u you`)
PGID=1000
# TMDB_API_KEY=...                        # optional: your own TMDB key instead of the built-in one
```

Then start it and watch it come up (the first start deploys the database functions, about a
minute):

```sh
docker compose up -d
docker compose ps          # lar turns (healthy)
docker compose logs -f lar
```

Open `LAR_BASE_URL`, create the owner account (the first account is the owner), and add your
libraries under Admin, Libraries. Each library has one kind: with `Movies/` and `Music/` in
`LAR_LIBRARY`, add `/media/library/Movies` of kind Movies and `/media/library/Music` of kind
Music. More folders: add one read-only line per folder under the `lar`
service's `volumes:` (`- /mnt/nas/shows:/media/shows:ro`) and add `/media/shows` as a library
of its kind.
People sign in once at `LAR_BASE_URL`, and `LAR_BASE_URL/movies` and `LAR_BASE_URL/music`
open with that sign-in.

- **Image.** `LAR_IMAGE` defaults to `ghcr.io/lmdevv/lar:latest`, the newest release. Best
  is the release your checkout is at (`git checkout vX.Y.Z` with `:X.Y.Z`), or `main` with
  `:main` to follow development, since `compose.yaml` passes the settings of its release.
  `docker compose build` builds the image from your checkout instead. Images exist for amd64 and
  arm64; Quick Sync drivers are amd64 only.
- **Settings.** Every name in `.env.example`, explained on the [settings page](https://lar-docs.lmdev.workers.dev/settings/). The
  install sets the rest (paths, ports, Convex credentials, the media service's key) itself.
- **Privileges.** s6 runs init as root only to set up. It runs the media service as `PUID:PGID`
  with no capabilities, and the Convex backend and Caddy as their own unprivileged users.

## NixOS

```nix
# flake.nix
inputs.lar.url = "github:lmdevv/lar";    # or github:lmdevv/lar/v0.15.0 to pin a release

# in nixosSystem { modules = [ ... ]; }
inputs.lar.nixosModules.default
{
  services.lar = {
    enable = true;
    libraryDirs = [ "/srv/media/movies" "/srv/media/shows" "/srv/media/music" ];
    listenAddress = "100.64.0.1";                     # the host's Tailscale address
    publicUrl = "http://nas.tailnet.ts.net:8080";
    hardwareAcceleration = "qsv";                     # see GPU below; "auto" by default
    environmentFile = "/run/secrets/media.env";       # OMDB_API_KEY=..., from agenix or sops-nix
  };
}
```

`nixos-rebuild switch`, then `systemctl status lar-server` and `journalctl -u lar-server -f`.
The core's Convex backend runs as the `lar-core-convex` OCI container (Podman unless
`virtualisation.oci-containers.backend` says otherwise); the media service runs natively as the
sandboxed `lar-server` unit, as the `lar-server` user, with read-only access to
`libraryDirs`. The `lar-proxy` unit runs Caddy
with the image's routes on `listenAddress:port`. The backend and the media service
listen on loopback only, on the ports in `internalPorts`. The service user must be able to
read them; add a group with `users.users.lar-server.extraGroups` if your files are not
world-readable. Every unit, user, and folder the module makes has a `lar` name (ADR 0029).

Every setting has an option (`nixos-option services.lar` lists them); `extraEnvironment` sets
anything else, and `environmentFile` keeps secrets out of the Nix store. The flake also exports
`packages.<system>.lar`, `overlays.default` (`pkgs.lar`), and a VM test
(`nix build .#checks.x86_64-linux.vm`).

## Remote access

### Tailscale (recommended)

Put the host on your tailnet and bind the port to its Tailscale address (`LAR_BIND` or
`listenAddress`). Use the MagicDNS name in the public URL. Every device on the tailnet can
reach it, and nothing else can. Traffic is encrypted by WireGuard; Lar itself speaks plain
HTTP.

For HTTPS on the tailnet (needed by some browsers for features like casting), keep the default
`127.0.0.1` bind and let `tailscale serve` terminate TLS with the tailnet's certificate:

```sh
tailscale serve --bg --https=443 http://127.0.0.1:8080
```

and set `LAR_BASE_URL=https://nas.tailnet.ts.net` (`publicUrl`). Trust that proxy too, as in
[Trusting a proxy in front](#trusting-a-proxy-in-front).

### Guest links over Tailscale Funnel

Guest links can open on a public address while the household keeps its private one. Lar serves
that guest address for guest links and nothing else: the guest page, the movies or music guest
player, and the streams a link names. `/` sends a guest who leaves to the guest page, every other
path answers 404 there, and only guests sign in (ADR 0007). An admin may also let agents reach
`/mcp` there with API keys switched to it ([Let an agent in from the internet](https://lar-docs.lmdev.workers.dev/agents/#let-an-agent-in-from-the-internet)). Anyone with a link plays it from any
network, with no Tailscale of their own.

The guest address needs a host name of its own, apart from the household's `LAR_BASE_URL`. For
example, the household reaches `https://media.tailnet.ts.net`, a Tailscale Service that only the
tailnet reaches, and guests reach the host's own name, `https://nas.tailnet.ts.net`, through Funnel.

1. Allow Funnel for the host in the tailnet policy file, with the `funnel` node attribute:

   ```json
   "nodeAttrs": [{ "target": ["tag:media"], "attr": ["funnel"] }]
   ```

   Use the host's tag or its owner as the target.

2. Open Lar's port to the internet on the host's name. Funnel serves HTTPS with the tailnet's
   certificate and passes each request to Lar on loopback:

   ```sh
   tailscale funnel --bg --https=443 http://127.0.0.1:8080
   ```

3. Set the guest address to that name and restart Lar: `LAR_GUEST_URL=https://nas.tailnet.ts.net`
   in `.env` for Compose, or `guestUrl = "https://nas.tailnet.ts.net";` on NixOS. It needs a host
   other than the household's address (`LAR_BASE_URL`, `publicUrl`), or Lar refuses to start. In
   the image it may not name `127.0.0.1`, where the health check and the CLI reach the container.

4. Trust Funnel as a proxy, so each guest gets their own sign-in and request limits, as in
   [Trusting a proxy in front](#trusting-a-proxy-in-front): `trustedProxies = [ "127.0.0.1/32" ];`
   on NixOS, `LAR_TRUSTED_PROXIES=172.16.0.0/12` for Compose.

5. Turn guest links on in Admin, Guests, which shows the guest address. Links made from then on
   open at it. Agents from the internet are a second switch on the same page.

Lar treats every request that comes through Funnel as one for the guest address, whatever host it
names. Funnel picks its site by the TLS name and passes the `Host` header on as the client wrote
it, but it marks its requests with `Tailscale-Funnel-Request`, which Lar's Caddy checks, so a
forged `Host` never reaches the household's pages. With no guest address set, every request
through Funnel answers 404.

Funnel carries its traffic through Tailscale's own servers, which limit its bandwidth, so a
high-bitrate movie can stall for a guest where the household's stream plays smoothly. Guest streams
also have the lowest priority when transcodes are full (ADR 0014).

### Caddy on your LAN

A reverse proxy with TLS for a LAN name, with Lar bound to `127.0.0.1`. The proxy forwards
the one port, and Convex's WebSocket under `/convex` passes through as is.

```caddyfile
movies.home.arpa {
	tls internal
	reverse_proxy 127.0.0.1:8080
}
```

Set `LAR_BASE_URL=https://movies.home.arpa`. Every browser and phone must trust
Caddy's local root CA: copy `pki/authorities/local/root.crt` from Caddy's data folder (such as
`/var/lib/caddy/.local/share/caddy` on NixOS) to each device and install it as a trusted root.
`caddy trust` only installs it on the machine Caddy runs on. On NixOS,
`services.caddy.virtualHosts` takes the same blocks. Keep the proxy on the LAN or tailnet; do not port-forward it.

### Trusting a proxy in front

The media service limits unauthenticated routes (artwork, `/api/health`, `/api/client-config`)
per client, by the client address Lar's own Caddy resolves. A proxy in front, such as the TLS
proxies above, connects from one address for everyone, so name it as trusted and Lar takes the
client from the `X-Forwarded-For` it sends:

- **NixOS:** `trustedProxies = [ "127.0.0.1/32" ];` for a proxy on the same host.
- **Compose:** `LAR_TRUSTED_PROXIES=172.16.0.0/12` in `.env`. Docker's port publishing makes a
  proxy on the host connect from the Docker bridge, not from `127.0.0.1`.

The value is space-separated CIDRs, empty by default, which trusts no proxy. Trust only proxies
you run: a trusted address can name any client.

## GPU transcoding

Most plays need no transcoding: Lar streams the original file or remuxes it. When a device
cannot play the video, the media service transcodes, on the GPU when it can and in software (up
to 1080p) otherwise. `GET /api/health` reports what it found.

**Intel Quick Sync** works on Gen12 and newer iGPUs, including Tiger Lake, and Arc cards.

- Compose: `docker compose -f compose.yaml -f compose.qsv.yaml up -d` passes `/dev/dri` through
  and sets `HARDWARE_ACCELERATION=qsv`. The amd64 image carries Intel's iHD VA-API driver and the
  oneVPL runtime. `QSV_DEVICE` picks another render node on hosts with several GPUs
  (`ls -l /dev/dri/by-path`).
- NixOS: `hardwareAcceleration = "qsv"` enables `hardware.graphics` with `intel-media-driver` and
  `vpl-gpu-rt`. `"auto"` (the default) gives the service the render nodes and probes them without
  touching the host's graphics configuration; `"none"` keeps it away from the GPU.

**Render group.** The service must open `/dev/dri/renderD128`, which is owned by the host's
`render` group (`stat -c '%G %g' /dev/dri/renderD128`). Init in the image adds the media
user to whichever group owns each passed-through render node, so the GID need not match inside
the container. On NixOS the module adds the `lar-server` user to `render` and `video` and allows the
DRM devices in the unit's sandbox whenever `hardwareAcceleration` is not `none`. With rootless
Podman, add `--group-add keep-groups` so the container keeps your user's `render` membership.

**Intel and AMD VA-API**, for AMD GPUs, older Intel iGPUs, and any ffmpeg without Quick Sync. The
passthrough is the same (`/dev/dri`, the render group), and the amd64 image carries Intel's iHD
and Mesa's AMD VA-API drivers. `LIBVA_DRIVER_NAME` (`iHD` for Intel, `radeonsi` for AMD) overrides
the driver libva detects.

- Compose: `docker compose -f compose.yaml -f compose.vaapi.yaml up -d` sets
  `HARDWARE_ACCELERATION=vaapi`; `VAAPI_DEVICE` picks another render node.
- NixOS: `hardwareAcceleration = "vaapi"` enables `hardware.graphics` with `intel-media-driver`
  (Mesa provides AMD's driver); `vaapiDevice` picks the node.
- `auto` considers Quick Sync, VA-API, NVENC, and software. A device whose screen shows HDR gets
  an HDR10 or HLG source re-encoded as HEVC Main 10 HDR; for any other, HDR is tone-mapped on the
  GPU, with libplacebo on Vulkan where Mesa's Vulkan driver works, else with the GPU's own tone map
  (`tonemap_vaapi`); a GPU that can do neither fails over to software, which tone-maps with
  `zscale` when the ffmpeg build has it.
- Check a host by hand with the same pipeline the service runs (the render node may differ):
  `ffmpeg -init_hw_device vaapi=va:/dev/dri/renderD128 -filter_hw_device va -hwaccel vaapi
  -hwaccel_output_format vaapi -hwaccel_device va -i input.mkv -t 10 -vf
  scale_vaapi=w=1280:h=720:format=nv12 -c:v h264_vaapi -b:v 4000000 -f null -`.

Check VA-API inside the container:

```sh
docker compose exec -u lar lar vainfo --display drm --device /dev/dri/renderD128
```

**NVIDIA NVENC** uses the host's NVIDIA driver with either NVIDIA kernel module.
Install the driver's CUDA, video, and Vulkan libraries. Lar checks what FFmpeg and the
card can run together. Run `lar admin server status` to see the results.

- For Compose, configure the NVIDIA Container Toolkit for Docker. Run
  `docker compose -f compose.yaml -f compose.nvenc.yaml up -d` to give Lar access to the GPUs.
- On NixOS, use `hardwareAcceleration = "nvenc"` or leave `"auto"` enabled.
  Both allow the NVIDIA devices through the service sandbox. If libplacebo fails its
  picture probes, check the [tested FFmpeg builds](nvenc-verification.md) and select a
  working one with `services.lar.ffmpegPackage`.
- To choose a card, set `CUDA_DEVICE` in Compose or `cudaDevice` on NixOS to its index in
  PCI bus order or its full `GPU-` UUID from `nvidia-smi -L`. The default is `0`.

## Where data lives

| What                                           | Compose                                  | NixOS                       |
| ---------------------------------------------- | ---------------------------------------- | --------------------------- |
| The core's database, file storage, and secrets | `lar-data` volume, `/data/core`          | `/var/lib/lar/core`         |
| The media service's key (root only)            | `lar-data` volume, `/data/core/secrets`  | `/var/lib/lar/core/secrets` |
| Nightly backups                                | `lar-data` volume, `/data/core/backups`  | `/var/lib/lar/core/backups` |
| Service state and caches                       | `lar-data` volume, `/data/server/media`  | `/var/lib/lar/server`       |
| `lar` CLI logins                               | `lar-data` volume, `/data/server/config` | each user's `~/.config/lar` |
| Transcode segments (disposable)                | `lar-transcode` volume                   | `/var/cache/lar/transcode`  |
| Your library                                   | read-only bind mounts under `/media`     | `libraryDirs`, read-only    |

If the media service's key file is lost, the next start issues the service a new key and retires the old one.

Volumes are named `lar_<name>` (`docker volume inspect lar_lar-data`). To keep backups on
another disk, bind a host folder over them: `- /srv/backups/media:/data/core/backups` under the
`lar` service's `volumes:` (or `backupDir` on NixOS). Transcode segments can live in memory:
replace the `lar-transcode` line with
`- { type: tmpfs, target: /transcode, tmpfs: { size: 8g } }`, sized above `MIN_FREE_TRANSCODE_MB`
plus a few GB per stream.

## Backups

Every night at 03:00 UTC the media service exports the core's whole database, file storage
included, into the backup folder and keeps `BACKUP_RETENTION_DAYS` (14) days. Each upgrade backs
up first. Back up now with Admin → Backups at `LAR_BASE_URL`.

Copy the archives off the box with your usual tool (restic, borg, rsync) from the backup folder.
They hold password hashes, so store them as carefully as the server. Restoring, including onto a
new machine: `docs/operations.md`.

## Upgrading

Compose: keep the checkout and the image on the same release, since `compose.yaml` passes the
settings that release's image reads.

```sh
cd lar && git fetch --tags && git checkout v0.15.0
# in deploy/compose/.env: LAR_IMAGE=ghcr.io/lmdevv/lar:0.15.0
cd deploy/compose && docker compose pull && docker compose up -d
```

For the edge, `git pull` on `main` with `LAR_IMAGE=ghcr.io/lmdevv/lar:main`.

NixOS: `nix flake update lar && nixos-rebuild switch` (or move the pinned tag). Both back up
before the new version deploys its functions; `docs/operations.md` ("Upgrading") covers rolling
back. An install from 0.11 or earlier takes some steps once first, which `docs/operations.md`
("From 0.11 or earlier") lists.
