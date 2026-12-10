# Operations

Running a Lar install: what the two installs do at startup, where state lives, backups and
restores, upgrades, hardware acceleration, and telemetry. The README has the quick start.

## What runs

| Piece             | Compose (`deploy/compose`)                                  | NixOS (`services.lar`)                         |
| ----------------- | ----------------------------------------------------------- | ---------------------------------------------- |
| Convex backend    | the core's, in the image                                    | `lar-core-convex` OCI container                |
| Media service     | in the image, runs as `PUID:PGID`                           | native `lar-server.service`, user `lar-server` |
| Caddy, one port   | in the image, port 8080                                     | `lar-proxy.service` on `listenAddress:port`    |
| Web clients       | account client by Caddy, movies client by the media service | the same                                       |
| Core database     | `lar-data` volume, `/data/core`                             | `dataDir/core` (`/var/lib/lar/core`)           |
| Media service key | `lar-data` volume, `/data/core/secrets`, root only          | `dataDir/core/secrets`, root only              |
| Service state     | `lar-data` volume, `/data/server/media`                     | `dataDir/server`                               |
| Backups           | `lar-data` volume, `/data/core/backups`                     | `backupDir` (`dataDir/core/backups`)           |
| HLS segments      | `lar-transcode` volume                                      | `transcodeDir` (`/var/cache/lar/transcode`)    |
| Libraries         | bind mounts under `/media`, read-only                       | `libraryDirs`, read-only to the service        |

One Convex backend, the core's, holds every domain (ADR 0027). It and the media service listen on
loopback only. Caddy serves them on the one port with the routes in
`deploy/image/rootfs/etc/caddy/Caddyfile`. Convex's HTTP actions stay inside the install (ADR 0025).

Every start, as root, before the media service runs unprivileged (on NixOS, after
`lar-server-folders` has checked the folders, ADR 0029):

1. Derive the core's admin key from the backend's instance secret. It is never written to disk
   except into the service's private environment, under `/run/lar` in the image and
   `/run/lar-server` on NixOS (tmpfs).
2. If the release or the core's functions changed, export a backup first:
   `core-manual-<timestamp>.zip` in the backup folder, owned by the service user.
3. Deploy the core's bundled Convex functions (`packages/platform`).
4. Configure the deployment with `packages/platform/scripts/configure.ts`: Convex Auth's JWT keys
   and the ticket key ring, `LAR_TICKET_KEYS`, which it first moves from its old name on an
   install upgraded from 0.11 or earlier. Existing values are kept, so this is safe to repeat.
5. Store the install's guest address, `LAR_GUEST_URL` (`guestUrl` on NixOS), in the core with
   `core/guests/access:setAddress`, or none. Clearing it turns guest links off (ADR 0007).
6. On the first start, create the media service's service principal and issue its key into
   `core/secrets/media-service-key`, which only root can read. Later starts reuse the file. If
   the file is missing, the start issues a new key to the same principal, and that key's first
   sign-in retires the old one.
7. Read `LAR_TICKET_KEYS` from the core deployment for the media service.
8. Start the media service with its secrets in `media.env` there (mode 0600, owned by the
   service user). No secret is in the image, the Nix store, a command line, or the web clients.

## Run Convex CLI commands against the core

The core's Convex CLI runs inside the install with the core's admin key. In the image:

```sh
docker compose exec lar sh -c '
  export CONVEX_SELF_HOSTED_URL=http://127.0.0.1:3210
  export CONVEX_SELF_HOSTED_ADMIN_KEY="$(sed -n "s/^CONVEX_SELF_HOSTED_ADMIN_KEY=//p" /run/lar/media.env)"
  cd /app/platform
  node node_modules/convex/bin/main.js env list'
```

On NixOS, run the same commands as root with `lar-core-convex` (from the package) in place of
`node node_modules/convex/bin/main.js`, `CONVEX_SELF_HOSTED_URL` set to
`http://127.0.0.1:<internalPorts.coreConvex>` (3210 by default), and the admin key from
`/run/lar-server/media.env`.

## Backups

- A Convex cron requests a backup every night at 03:00 UTC. The media service runs it as a job:
  `convex export --include-file-storage` of the core into a hidden partial file in the backup
  folder, renamed to `media-nightly-<timestamp>.zip` (or `media-manual-…`) only when the export
  succeeded. Any other `.zip` in the folder lists as a manual backup taken at its file time and
  restores the same way.
- Archives are `0600` in a `0700` folder owned by the service user: they hold every account's
  password hash and the hashes of the API keys, the media service's included. Copy them off the
  machine with the same care.
- After a new backup succeeds, archives older than `BACKUP_RETENTION_DAYS` (14) are deleted. The
  new archive is never deleted, and nothing is pruned after a failed backup.
- Back up now: **Admin** → **Backups** in the account client, or `lar admin backups run`.
- Deployment environment variables, Convex Auth's JWT keys and `LAR_TICKET_KEYS`, are not part
  of an export. A restore keeps the current ones, and the startup configuration fills in anything
  missing.

## Restore

Restore from **Admin** → **Backups** in the account client, as an owner or an admin. The CLI has
no restore command.

The media service (`POST /api/backups/restore`) then:

1. runs `convex import --replace-all` with the archive (only archives inside the backup folder),
2. settles the jobs the snapshot caught mid-run (`core/maintenance:settleRestoredJobs`): the
   backup being restored succeeds, and the other jobs go back to the queue,
3. ends every session opened before the restore and turns agents from the internet off
   (`core/maintenance:endAllSessions`): everyone, including the admin who restored, signs in again,
   and an admin turns the setting on and each owner switches their key again before an agent can
   use the guest address. API keys and device grants stay, so the media service signs back in with
   its key,
4. lists the archives on disk again, since the snapshot's backup list is older.

The restore replaces everything in the core: accounts, libraries, catalogs, history, and settings.
Files on disk are not touched; the next library scan reconciles them.

### Issue the service key again after a restore

An archive holds only the service keys that existed when it was taken. After you restore an
archive older than the media service's key, or one from another install, the core refuses the
key, and `/api/health` reports the backend as `connecting` from then on. To issue a new key:

- Compose: run `docker compose exec lar rm /data/core/secrets/media-service-key`, then
  `docker compose restart lar`.
- NixOS: run `rm /var/lib/lar/core/secrets/media-service-key` as root, then
  `systemctl restart lar-server`.

The start issues a new key, to a new service principal if the restored database does not hold the
recorded one. Artwork keys are sealed under the service key, so images fail until the next scan
of each library or a metadata refresh writes new keys. Start again any import that was queued
before the new key.

### Restoring onto a new machine

1. Install Lar (Compose or NixOS) and start it once.
2. Copy the archive into the backup folder
   (`docker compose cp backup.zip lar:/data/core/backups/` and
   `docker compose exec lar chown lar:lar /data/core/backups/backup.zip`, or into
   `backupDir` owned by `lar-server` on NixOS) and restart the media service, which lists it.
3. Create a temporary owner account in the account client at `/` (the first account on an empty
   deployment is the owner), then restore the archive as above. The snapshot's accounts replace
   the temporary account.
4. Issue the service key again, as above, since the new install's key is not in the archive.
5. Mount the libraries at the same paths as before, or edit each library's folders afterwards.

### Restoring without the media service

If the media service cannot start, restore with the core's Convex CLI in the image:

```sh
docker compose exec lar sh -c '
  export CONVEX_SELF_HOSTED_URL=http://127.0.0.1:3210
  export CONVEX_SELF_HOSTED_ADMIN_KEY="$(sed -n "s/^CONVEX_SELF_HOSTED_ADMIN_KEY=//p" /run/lar/media.env)"
  cd /app/platform
  before="$(($(date +%s) * 1000))"
  node node_modules/convex/bin/main.js import --replace-all --yes /data/core/backups/<archive>.zip
  node node_modules/convex/bin/main.js run core/maintenance:settleRestoredJobs "{\"before\": $before}"
  node node_modules/convex/bin/main.js run core/maintenance:endAllSessions "{\"before\": $before}"'
docker compose restart lar
```

On NixOS, run the same commands as described in "Run Convex CLI commands against the core", then
`systemctl restart lar-server`. If the archive is older than the media service's key, issue the key
again before the restart.

## Upgrading

Releases are git tags `vX.Y.Z`. Each one publishes the image as `X.Y.Z`, `X.Y`, and, unless a
higher version is already tagged, `latest` (pre-releases such as `v0.5.0-rc.1` only as
`0.5.0-rc.1`); `main` publishes `:main`, the edge,
and every build also gets `sha-<commit>`. The NixOS module follows whatever revision the flake
input points at. A release also publishes the `lar` CLI at the same version: `@lmdevv/lar` on
npm and standalone binaries on the tag's GitHub Release. Upgrade a CLI installed that way with
`npm install -g @lmdevv/lar@X.Y.Z` or the release's binary, fetched with `curl` as in the
[README](../README.md#cli) (macOS quarantines a browser download, and Gatekeeper then blocks the
ad hoc signed binary until `xattr -d com.apple.quarantine`); the image and the Nix modules carry
their own.

| Track     | Compose `LAR_IMAGE`                              | NixOS flake input          |
| --------- | ------------------------------------------------ | -------------------------- |
| A release | `ghcr.io/lmdevv/lar:latest`, `:X.Y`, or `:X.Y.Z` | `github:lmdevv/lar/vX.Y.Z` |
| Edge      | `ghcr.io/lmdevv/lar:main`                        | `github:lmdevv/lar`        |

Releases up to 0.11 keep their images under the old name, which [From 0.11 or earlier](#from-011-or-earlier) gives.

### Compose

Keep the checkout and `LAR_IMAGE` on the same release, since `compose.yaml` passes the settings
and volumes that release's image expects. The image carries the core's Convex backend itself. `:latest`
follows the newest release whatever the checkout, so pin the version when you check out a tag.

```sh
cd lar && git fetch --tags && git checkout vX.Y.Z      # or `git pull` on main for the edge
cd deploy/compose
# .env: LAR_IMAGE=ghcr.io/lmdevv/lar:X.Y.Z             # or :main for the edge
docker compose pull
docker compose up -d
docker compose logs -f lar     # "upgrading the core from <previous> to X.Y.Z; backing up to ... first"
```

### NixOS

```sh
nix flake update lar           # or point the input at the new tag
nixos-rebuild switch
journalctl -u lar-server -f
```

Evaluation refuses a `dataDir`, `backupDir`, or `transcodeDir` that overlaps a library.

Before every start, `lar-server-folders` checks the folders, and the media service and the
core's Convex container start only if it passes. As root, it refuses a `dataDir` that is a
symlink, a mount point, or under a folder another user can change, then makes the folders that
are missing. As `lar-server`, it refuses to start unless `dataDir/server`, `backupDir`,
and `transcodeDir` are plain folders of `lar-server`'s, with everything in them: no symlink on
their paths, no mount at or inside them, and no folder above them that a user other than root or
`lar-server` can change. `journalctl -u lar-server-folders` says which check failed and how
to fix it.
To put a folder on its own disk, mount the disk elsewhere and point the option at a folder inside
it.

### From 0.11 or earlier

The releases after 0.11 install under new names, and nothing reads the old ones. Settings named
`MEDIA_*` are named `LAR_*`. The image is `ghcr.io/lmdevv/lar`, and the repository is
`lmdevv/lar`. The Compose project and its service are `lar`, and its data volume is
`lar_lar-data`. The NixOS module is `services.lar`, and its units and user are named `lar-*`.
The CLI is `lar`, with options `programs.lar`.
Take the steps below once, in order. Each step is safe to run again.

GitHub sends the old repository's URLs to the new one. To point a checkout at the new URL, run
`git remote set-url origin https://github.com/lmdevv/lar.git`.

#### Compose

Run these steps in the checkout's `deploy/compose` folder. The old install keeps running until
step 4. Step 5 copies the data volume, so the disk needs room for a second copy of it until you
remove the old one (`docker system df -v` lists its size).

1. Check out the new release:

   ```sh
   git fetch --tags && git checkout vX.Y.Z
   ```

2. Rename the settings in `.env`. Until you do, `docker compose` stops with
   `required variable SETTINGS_RENAMED_TO_LAR is missing a value`.

   ```sh
   sed -i -E 's/^(export +)?MEDIA_/\1LAR_/' .env       # macOS: sed -i '' -E ...
   ```

3. If `.env` pins the image, change it to the new name, `LAR_IMAGE=ghcr.io/lmdevv/lar:X.Y.Z`.
   Then pull the image:

   ```sh
   docker compose pull
   ```

4. Stop the old project, `media`. Its volumes stay. If you ran 0.11 under another project name
   (`-p` or `COMPOSE_PROJECT_NAME`), use that name here and in step 5.

   ```sh
   docker compose -p media down --remove-orphans
   ```

5. Copy the old data volume, `media_media-data`, into the new project's data volume:

   ```sh
   ./copy-media-data.sh                        # another project: ./copy-media-data.sh <project>_media-data
   ```

   The script copies with the image from step 3 and changes nothing in the old volume. A copy
   that stopped part way starts over. When the new volume already holds this install, the
   script does nothing. It refuses a new volume that holds another install, such as one that a
   `docker compose up` started before the copy. HLS segments are a cache, so
   `media_media-transcode` stays behind.

6. Start the new release:

   ```sh
   docker compose up -d
   docker compose logs -f lar     # "upgrading the core from <previous> to X.Y.Z; backing up to ... first"
   ```

The first start moves the core's ticket key ring to its new name, so tickets issued before the
upgrade, downloads' included, keep working. Once you have signed in and your libraries are
there, remove the old volumes:

```sh
docker volume rm media_media-data media_media-transcode
```

#### NixOS

1. In your flake, point the input at the new repository and rename it on every line that names
   it. For example, `inputs.media.url = "github:lmdevv/media";` becomes
   `inputs.lar.url = "github:lmdevv/lar/vX.Y.Z";`, `inputs.media.inputs.nixpkgs.follows` becomes
   `inputs.lar.inputs.nixpkgs.follows`, and `inputs.media.nixosModules.default` becomes
   `inputs.lar.nixosModules.default`. A line left on `inputs.media` makes `nix flake update lar`
   in step 4 fail with `cannot find flake 'flake:media'`.
2. In your configuration, rename every option and override that names the old module:

   | 0.11 or earlier                                         | Now                                         |
   | ------------------------------------------------------- | ------------------------------------------- |
   | `services.media.*`                                      | `services.lar.*`                            |
   | `users.users.media-server.*`, such as `extraGroups`     | `users.users.lar-server.*`                  |
   | `systemd.services.media-server.*`, such as `unitConfig` | `systemd.services.lar-server.*`             |
   | `systemd.services.media-proxy.*`                        | `systemd.services.lar-proxy.*`              |
   | `systemd.services.media-server-folders.*`               | `systemd.services.lar-server-folders.*`     |
   | `systemd.services.podman-media-core-convex.*`           | `systemd.services.podman-lar-core-convex.*` |
   | `MEDIA_*` in `extraEnvironment` or `environmentFile`    | `LAR_*`                                     |
   | `programs.media.*`, the CLI's options                   | `programs.lar.*`                            |
   | `homeManagerModules.media`, in Home Manager             | `homeManagerModules.lar`                    |

   A `systemd.services` override left under an old name makes an empty unit instead of an
   error, so search the configuration for `media-server`, `media-proxy`, and
   `media-core-convex`. With Docker as the container backend, the container's unit starts with
   `docker-` instead of `podman-`.

3. Keep the data where it is. The default `dataDir` is now `/var/lib/lar`, so if the
   configuration does not set `dataDir`, set the old default:

   ```nix
   services.lar.dataDir = "/var/lib/media";
   ```

   A `dataDir` that the configuration already sets stays as it is. The default `transcodeDir` is
   now `/var/cache/lar/transcode`, which starts empty.

4. Update the lock file and switch:

   ```sh
   nix flake update lar
   sudo nixos-rebuild switch
   ```

   NixOS removes the `media-server` user and makes `lar-server` with a new uid. The module never
   changes the owner of files that already exist (ADR 0029). So `lar-server-folders` refuses the
   start while `dataDir/server` and `backupDir` belong to the old uid. The switch reports
   `lar-server-folders.service` as failed, and `lar-server` and the Convex container stay
   stopped until step 5 starts them.

5. Read the refusal:

   ```sh
   journalctl -u lar-server-folders
   ```

   It names the old uid and the command that gives the folders to `lar-server`. Check that
   `pgrep -u <uid>` prints nothing. Then run the printed command and start the service. With
   `dataDir = "/var/lib/media"` and the default `backupDir`, the commands are:

   ```sh
   sudo find /var/lib/media/core/backups /var/lib/media/server -xdev \( -type d -o -links 1 \) -execdir chown -h lar-server:lar-server {} +
   sudo systemctl start lar-server
   ```

   A custom `backupDir` or `transcodeDir` is in the printed command too.

6. Follow the start with `journalctl -u lar-server -f`. If nothing else uses the old default
   transcode folder, remove it with `sudo rm -rf /var/cache/media`.

#### The CLI and the apps

The CLI is `lar`. Install it from `@lmdevv/lar` on npm, the release's `lar-<os>-<arch>` binary,
or `programs.lar`, and remove `@lmdevv/media`. It keeps its sign-ins in `~/.config/lar`, so run
`lar auth login` once. Rename the variables you export, such as `LAR_SERVER_URL`, `LAR_PROFILE`,
`LAR_CORE_URL`, and `LAR_CORE_API_KEY`.

The web apps and the iOS apps keep their sign-ins under new names, so everyone signs in once
more. The iOS apps install as new apps beside the old ones.

#### Going back to 0.11

- Compose: stop the new project with `docker compose down`, check out `v0.11.1`, rename the
  settings back with `sed -i 's/^LAR_/MEDIA_/' .env` (`sed -i ''` on macOS), and set
  `MEDIA_IMAGE=ghcr.io/lmdevv/media:0.11.1` if `.env` pins the image. Then run
  `docker compose up -d`. 0.11 starts on its old volume as it was at the upgrade. Changes made
  since then are only in `lar_lar-data`.
- NixOS: run `sudo nixos-rebuild switch --rollback`. NixOS makes the `media-server` user again.
  If `media-server-folders` then refuses the start, run the command it prints, and start
  `media-server`. 0.11 makes itself a new ticket key ring, so tickets issued before the rollback
  stop working.

### What an upgrade does

The first start of a new version exports a backup of the core, `core-manual-<timestamp>.zip`,
before it deploys the new functions. A new version is a new release or any build whose Convex
functions differ: the image and the Nix package record a hash of the core's functions, so
following `main` or building locally backs up too. Convex refuses to
deploy a schema the stored documents do not match, so such a deploy fails and the start stops with
the old functions still in place; restarts after that do not export again for the same version.
Convex backend upgrades ride along with Lar releases; never change its image on your own.

### Rolling back

1. Go back to the previous version: `git checkout vX.Y.Z` and its image tag
   (`LAR_IMAGE=ghcr.io/lmdevv/lar:X.Y.Z`, then `docker compose up -d`), or
   `nixos-rebuild switch --rollback`. To go back to 0.11 or earlier, follow "Going back to 0.11"
   above.
2. If the older functions start, restore the `core-manual-…` archive the upgrade took (**Admin** →
   **Backups** in the account client). If they do not deploy over the newer data, restore without the
   media service (above) and start it again.

### Releasing

For maintainers. One version covers the image, the Nix packages, `@lmdevv/lar` on npm, the CLI
binaries, and the iOS apps. `scripts/check-version.sh`, run by CI and the pre-commit hook, fails
while any workspace package or iOS app's `expo.version` (in `apps/mobile/*/app.json`) carries
another version, and when the version is not a semantic version without build metadata (`0.5.0`,
`0.5.0-rc.1`), the only versions the iOS apps compare.

1. On `main`, set every package's version, then commit and merge it:

   ```sh
   pnpm -r exec npm pkg set version=0.5.0
   node -e 'const fs = require("node:fs"); for (const f of process.argv.slice(1)) { const app = JSON.parse(fs.readFileSync(f, "utf8")); app.expo.version = "0.5.0"; fs.writeFileSync(f, `${JSON.stringify(app, null, 2)}\n`); }' apps/mobile/*/app.json
   scripts/check-version.sh     # 0.5.0
   ```

2. Tag the merged commit and push the tag:

   ```sh
   git tag -a v0.5.0 -m "Lar 0.5.0" && git push origin v0.5.0
   ```

The tag runs two workflows, and each refuses a tag that does not name the package version:

- `image.yml` runs the packaged-stack smoke test and publishes the multi-arch image, labelled
  `org.opencontainers.image.version` with the version.
- `release.yml` builds the standalone binaries on their own runners (`linux-x64`, `linux-arm64`,
  and `darwin-arm64`, signed ad hoc, from a pinned Node version) and checks each one's
  `--version`. It then waits for the tag's `image.yml` run. Only once that run has published the
  image does it publish `@lmdevv/lar` to npm through trusted publishing, with a provenance
  attestation, and create the GitHub Release with the binaries, `SHA256SUMS`, the third-party
  licenses (Node.js's among them), install notes, and generated notes.

If the image fails, nothing reaches npm or the Release: fix the cause, rerun `image.yml`, then
rerun `release.yml`. Every job can run again: npm skips a version it already has, and the release
replaces its assets and publishes a release an earlier run left as a draft.

`scripts/release-channel.sh` decides what a version becomes. The highest stable version among the
`v*` tags is npm's `latest` and the latest GitHub Release. A backport to an older line, such as
`v0.4.2` after `v0.5.0`, publishes under the npm dist-tag `release-0.4` and is not marked latest.
A pre-release such as `v0.5.0-rc.1` publishes under `next` and makes a GitHub pre-release.

npm only lets a trusted publisher be set on a package that exists, so a new package's name is
claimed by hand with a placeholder version, `0.0.0-stage`, just before its first tag is pushed; the
workflow then publishes the real version with its provenance. The registry makes a package's first
version `latest` whatever its dist-tag, so until the release is out an install gets the empty
placeholder: claim the name only when the tag is ready, and deprecate the placeholder at once. Run
it from an npm account in the `lmdevv` org (here for `@lmdevv/lar`):

```sh
npm login
mkdir -p /tmp/lar-stage && cd /tmp/lar-stage && echo '{}' > package.json
npm pkg set name=@lmdevv/lar version=0.0.0-stage license=MIT \
  description="Placeholder; install @lmdevv/lar@latest"
npm publish --access public --tag stage
npm deprecate @lmdevv/lar@0.0.0-stage "Placeholder; install @lmdevv/lar@latest"
```

Then, on npmjs.com, open `@lmdevv/lar` → Settings → Trusted publishing, choose GitHub Actions,
and enter the owner `lmdevv`, the repository `lar`, and the workflow `release.yml`. Push the tag;
`npm view @lmdevv/lar dist-tags` then shows `latest` on the release. Once a tag has published
through it, set Publishing access to require two-factor authentication and
disallow tokens.

## Remote access

The port listens on `127.0.0.1` by default. For use away from home, put the host on a Tailscale
tailnet and set the bind address (`LAR_BIND` on Compose, `listenAddress` on NixOS) to the
host's Tailscale address, or keep localhost and use `tailscale serve`. Do not expose the port to
the internet. It speaks plain HTTP, and every browser and CLI that uses Lar must reach it.

## Hardware acceleration

The media service runs each video stage (decode, deinterlace, scale, tone map, encode) on Intel
Quick Sync (QSV) when the device proves it can, then on VA-API (Intel and AMD), and otherwise on the
CPU. Quick Sync deinterlaces, scales, tone-maps, and encodes through ffmpeg's libvpl; it decodes through VA-API on
the same device, and maps the decoded surfaces into Quick Sync's without a copy. HDR and Dolby
Vision are mapped to SDR with libplacebo on a Vulkan device of the same GPU where it works (Mesa's
Vulkan driver: the image carries it; on NixOS `hardware.graphics` provides it), else with the GPU's
own tone map, darker in the shadows; the CPU maps with zscale and refuses Dolby Vision 5, which only
libplacebo reads. It probes each stage at start, in the background, and replaces a stage that fails
during a stream, first on the GPU without it and then in software.

- Compose: add `-f compose.qsv.yaml` (or `-f compose.vaapi.yaml` for VA-API) to pass `/dev/dri`
  through. The image carries Debian's ffmpeg 7.1 (built with libvpl), Intel's iHD VA-API driver,
  the oneVPL GPU runtime, and Mesa's VA-API drivers (amd64). Quick Sync covers Gen12 and newer
  iGPUs (Tiger Lake onwards) and Arc cards; older Intel iGPUs and AMD GPUs encode through VA-API.
- NixOS: `hardwareAcceleration = "qsv"` enables `hardware.graphics` with `intel-media-driver` and
  `vpl-gpu-rt`, gives the service the DRM render nodes and the `render` and `video` groups, and
  uses `ffmpeg-full` (the default nixpkgs `ffmpeg` has no libvpl). `"auto"` grants the devices and
  probes them without changing the host's graphics configuration. `"vaapi"` does the same for
  VA-API, with `vaapiDevice` for the render node.
- Verified on an Arc A380 in both installs (`QSV=1 scripts/stack-e2e.sh`,
  `HARDWARE_ACCELERATION=auto scripts/nixos-module-e2e.sh`).
- See what it found: `lar admin server status` prints the ffmpeg build, each GPU with its PCI id
  and drivers, and every capability it knows with its status (`unknown`, `verified`,
  `unsupported`), where and when its evidence came from and what it showed (`refused`,
  `inconclusive`), and any quarantine after a failure the probes reproduced. The admin Server page
  (and the iOS app's) shows the GPU and the counts. For one stream, the player's Stream info and
  `lar movies stream` list where each stage runs and any change after a failure with its reason
  (`disk full`, `probe failed too`). Reasons are codes, so these answers carry no line from
  ffmpeg's log, file path, or argument. The readable line goes to the server's log, which admins
  read with `lar logs`.

## Telemetry and logs

- Logs are one JSON object per line on standard output (`docker compose logs lar`,
  `journalctl -u lar-server`). The media service keeps the same lines, already redacted, in rotating
  NDJSON files under its data folder (`/data/server/media/logs` in the Compose volume,
  `/var/lib/lar/server/logs` on NixOS, private to the service): a new file each day and at
  each start. Each name carries a sequence number and the time of the file's first record
  (`media-000000000042-20261021T140503123Z.ndjson`), so `ls` lists the files in the order they
  were written, and reading and retention follow that order even when the clock steps back. The
  files together never grow past `LOG_MAX_MB` (512, at least 8): each holds at most an eighth of
  it (64 MiB at most), and the oldest is deleted before a write would pass the cap. Files last
  written more than `LOG_RETENTION_DAYS` (14) ago go too. `LOG_LEVEL` (`info`) sets the least
  severe level for both; at `warn` or `error` the retained log loses the `INFO` records playback
  diagnostics read (stream starts, player attaches, startups and stalls), and the timeline says
  so. Lines waiting to be written are capped at 8 MiB of text; past that they are dropped and
  counted (`RetainedLogs.dropped`). When the folder cannot be written or read, the service logs
  to standard output only, says so once (`RetainedLogs.unwritable`), retries with every batch,
  and `lar logs` says since when. A folder that comes back, such as a late mount, is listed
  again at once, so the files already in it count against the cap.
- Each HTTP response logs `HttpServer.response` at `DEBUG` with its method, status, time taken,
  and path (no query string, cut to 128 characters), so at the default `info` nothing a caller
  sends without a token reaches the retained log. A handler that died logs
  `HttpServer.handler_died` at `ERROR` with its cause. Every request gets a fresh UUID: each line
  logged while serving it carries it as `requestId`, and every response, a failed one too, sends
  it back in `x-request-id`. A caller's own `x-request-id` never replaces it; when it is 1 to 64
  letters, digits, `_`, or `-`, not shaped like a credential, and not a UUID that could pass for
  the service's own id, the lines carry it as `clientRequestId`. A stop ends open responses after 3 s, such as a direct-play file, which the
  player resumes with a range request; Compose gives the container 30 s to stop.
- `lar logs` reads the retained log without SSH or `sudo`: `--since 15m` or a time, `--until`,
  `--level warn`, `--session-id`, `--stream-id`, `--slow 1s`, `--grep`, and `--follow`. It needs
  an admin session. It runs the `media.diagnostics.logs` command (`POST /api/diagnostics/logs`),
  which answers at most 5000 records as one JSON object, `{records, truncated,
  unavailableSince}`; `--human` prints them as readable lines. `--follow` reads
  `POST /api/logs`, which streams the same records as NDJSON, prints one JSON record per line
  (readable lines with `--human`), and keeps printing new ones. A follow ends as the service
  shuts down, and `lar logs --follow` then exits `unavailable`.
- A failed media request (any 4xx or 5xx on `/media/`) logs `MediaRoutes.request_failed` at `WARN`
  with its playback session, at most 30 at once and one every 2 s per session (60, then one a
  second, per account), with path parameters cut to 64 characters. A ticket that is signed but
  expired or for another purpose still files its failure under its session, with the reason in
  `error`, such as `This ticket expired; start playback again`. Those refusals count against an
  account budget of their own, so replaying an old ticket cannot silence the account's real
  failures. The rest, and failures whose ticket is malformed, forged, or for another audience, log
  at `DEBUG`; every 30 s `MediaRoutes.request_failures_suppressed` counts the ones each session
  went over. A request
  after its session ended answers `410` and logs `MediaRoutes.request_after_session_ended` at
  `DEBUG` under its session, outside the budget and not counted as a failed request.
  Every HLS segment logs how long it took, split into waiting for the encoder, reading the disk,
  and writing to the network: `MediaRoutes.slow_segment` at `WARN` from one second,
  `MediaRoutes.segment` at `DEBUG` below. Stream starts, encoder restarts, mode changes, and ends
  (with the reason, such as `idle`) log at `INFO`.
- The web and iOS players report how long each session took to start, their stalls, errors,
  dropped frames (web only), hls.js segment load times, and recoveries to
  `POST /api/playback/diagnostics` with their playback's ticket, in batches the service validates
  and limits: each session 300 events at once, then 2 a second; each account 400 at once, then 8 a
  second, so four screens of one family account can each report every hls.js segment load. A
  refused batch, and a refused diagnostics read, answers `429` with `Retry-After`. They land in the same log as `Player.*` records. An event's
  stream counts as its `streamId` only when the stream is the ticket's playback's own (or ended in
  the last ten minutes); otherwise it is kept as `claimedStreamId`, which `--stream-id` does not
  match. `lar diagnostics playback <session-id>` builds a session's timeline from both sides;
  admins read any session and other accounts only their own, a few times a minute. Audio/video drift is not measured:
  no player reports it.
- The music web app, its guest page, and the iOS music app report each start of a song they stream
  to the same route, with that song's ticket: how long it took from the ask to play it to the first
  sound, and how much of it the ticket took; each stall after it played, with its length; the
  engine's errors (`mse`, `html-audio`, `avplayer`, or `cast`, with the kind and a detail stripped
  of URLs); a fall back to HTML audio or to a transcode, and why; each ticket renewal (`due`,
  `refused`, or `expired`) and whether a ticket came or the start ended first; and giving up on a
  song (`refused` or `failed`). The ask is a press, a group session's play, a Connect request, or
  autoplay, and a song loaded paused counts from the play that starts it. A stall is a wait for
  sound of at least 250 ms while the listener wants the song playing. Its first line goes out
  once it lasts that long, and its length counts from when the wait began. A shorter wait, such as
  a seek within what the engine holds, reports nothing, and so does a pause. A song that follows
  another without a gap reports nothing, since it starts without a wait, and a copy on the device
  reports nothing, since it has no ticket. A player sends one batch
  per playback every 10 s while it has events, and at once as the page is hidden or closes or the
  app leaves the foreground. It sends at most 30 lines per start and 60 in any 60 s, the counts
  of what it left out (`Player.events_dropped`) among them, in any order of reports and flushes,
  so a player stuck in a loop writes a bounded number of lines however long it runs. Events leave
  a start's last line for its count, which goes out as the start ends or the page or app goes
  away. A count that finds no line left in its start, or no room in the minute, joins one count
  marked `earlierStarts`, since it may hold earlier starts' events. That count goes out under the
  latest playback once its start has a line and the minute has room. That count also takes the
  events still queued once they are older than the 10 minutes the service accepts, as after the
  device slept. A count still waiting when the page or app goes away is lost. A player counts a start's lines until 200 other starts
  have sent a line since, and then counts that start from 0 again. A player loses a batch
  the service refuses rather than send it again. A
  fresh ticket or a fallback starts another playback of the same start, whose batches name the
  start's first (`startId`). `lar diagnostics playback <playbackId>`, given any of a start's
  playback ids, joins the start's playbacks of the same account into one timeline with the music
  stream route's lines: `MusicRoutes.stream` at `INFO` for a request from the song's first byte
  or for a seek's own encode, at `DEBUG` for later ranges and `HEAD`, and the route's failures,
  each counted as a failed request: an answer it could not serve, a transcode that failed and
  answered `502` (`MusicRoutes.transcode_failed`), and one that failed mid-stream and broke the
  stream off (`MusicResponses.live_failed`). An AAC transcode that failed and was replaced with the
  original logs `MusicRoutes.transcode_fallback`. Each transcode line names its `profile`. A `503`
  that asks the player to come back for a finished transcode is not a failure: the gapless player
  asks that way during every transcoded song. A
  playback that names another account's start reads alone. Nothing reports a song skipped while
  the media server was out of reach, or a song whose first ticket was refused: neither holds a
  ticket to report with.
- The music web app and the iOS music app report what the device itself decides about Connect
  and Jams to `POST /api/device-events` with the signed-in session's token. The core's answer for
  that session names the person and the device (the Connect device id); the batch names neither.
  A request with no token gets `401` at once, and a session on no device, such as a share-link
  guest's, gets `403` and writes nothing; a field outside the contract or a word outside its fixed set refuses the whole batch with
  `400`. Each line names the playback the device had loaded then (`playbackId`, and `startId`
  when that differs), as the device claims it. The lines: `Connect.request` with each request's
  `revision`, `ask` (`transport`, `load`, `stop`), `outcome` (`applied`; `stale` for an older
  revision; `not-leading` for a request a tab saw while another tab of the browser spoke for the
  device, told for the first such request each time the tab stops speaking, since the tab that
  speaks tells what it did with every one; `following-jam`;
  `other-song`, `nothing-playing`, `steer-refused`, `load-gone`, `load-replaced`, or
  `core-settled` for one settled without applying; `queue-write-failed`, `album-fetch-failed`, or
  `unknown-item` for a load dropped), `lagMs` (the server's time when decided minus the
  request's, null until the device has measured the server's clock), and `heldMs` (how long the
  device held it); `Connect.superseded` when a tap on the device made `requests` pending requests
  moot; `Connect.lead` when a browser tab gains or loses its device's requests, so each page load
  that takes them writes one (the iOS app always speaks for its device and writes none);
  `Connect.local_queue` when
  the iOS app moves onto its own queue of downloads or back (a line made while the server is out
  of reach is lost with its batch); `Connect.move_unanswered` with the `targetDeviceId` of a move
  of playback that got no answer in the app's 10 s; `Jam.follow` with the Jam and the follower's
  state (`following`, `buffering` once it lasts 250 ms, `blocked` by autoplay, `detached`, `held`, `unavailable` for a
  song this person may not play, `left`); `Jam.corrections`, at most one per 30 s, counting seeks,
  rate nudges, drift samples with their median and worst, player events ignored as stale, clock
  samples thrown away, and moves the Jam refused as the host's, sent only for a 30 s that held a
  correction, an ignored event, a thrown-away sample, a refused move, or a drift past the
  follower's own in-step distance (wider for a player that cannot change its rate), and on leaving
  for the rest of a window under the same rule, so a Jam followed in step writes none within a
  song: a song change can make one rate nudge on a follower, the host's too, so a song writes at
  most one summary per page; `LockScreen.press_ignored` on iOS for a press older than the person's newest
  choice; and `Device.events_dropped` with the count a device left out. A device sends a batch
  every 10 s while it has lines, and at once as the page is hidden or the app leaves the
  foreground, in a request that outlives the page. Each page, every tab of a browser as the iOS
  app, has its own reports and sends at most 30 lines in any 60 s, its count of what it left out
  and its own `Connect.lead` line among them (30 remote commands within a minute of a page load
  write 29 `applied` lines and a count of 1), in
  any order of reports and flushes, keeps the minute's last line for that count while it has one,
  folds lines older than the service's 10 minutes into it, and loses a count still waiting when
  the page or app goes away, and a batch the service refuses. Before it asks the core who is
  calling, the service takes 120 requests at once, then 2 a second, from each session the core
  accepted a token of, and as many from every other token together. A core token is a JWT whose
  subject names its person and session, and a page swaps in a new one about 9 minutes into each
  token's 10; the service remembers the session, so a swapped-in token keeps its session's budget,
  and a flood of made-up tokens holds back only a session it has not yet seen accepted: a page
  that signs in during the flood, or sends its first batch after the service restarts, until one
  of its batches gets through, which a steady flood can put off for as long as it lasts. It reads
  a token's claim without checking its signature, so a forged token draws on, and once the core
  refuses it ends, only the budget of the session it names, person and session both. Only that
  session's tokens and its media tickets carry the two ids, so whoever holds one of a person's
  stream addresses can hold back that session's lines, and nothing else of it. It
  forgets a session when the core refuses a token naming it, and keeps at most 32 sessions a
  person and 10,000 in all, forgetting the one accepted longest ago, so one person signing in again
  and again pushes out only their own. Remembering only picks the budget: the core checks every
  request. `POST /api/app-events` and `POST /api/client-errors` keep one budget for every token.
  Then each account 150 events at
  once, then 2 a second, and every account together 600, then 6 a second, in bodies of at most 32
  KiB with a declared length (`411` for a chunked body, `413` for a longer one). The rest answer
  `429` with `Retry-After`, and every 30 s `DeviceEvents.suppressed` counts them by account. `lar
  diagnostics device [--device-id <id>] [--since 2h] [--until <time>]` reads the caller's own
  devices' lines by when each decision happened, the last day by default; everyone, an admin too,
  reads only their own. A song's timeline (`lar diagnostics playback`) shows the lines that name
  one of its start's playbacks as `device` entries, from the start's own account only. A load's or
  a move's `applied` line is made before the device starts the song it asks for, so it names the
  playback loaded before, none on a device that had nothing loaded: find it with `lar diagnostics
  device`. Share-link guests send nothing: the music
  web app sends a platform guest to the guest page, which runs no Connect or Jam follower, and the
  guest address does not route this path. Connect commands sent to the controlling device
  (`targets control`) have no wait to time out, so only moves report going unanswered.
- The movies, music, and account web apps report their unexpected errors, a crashed page, an
  error a page's boundary caught, and uncaught errors and unhandled rejections, to
  `POST /api/client-errors` with the signed-in account's token; a signed-out page, such as
  sign-in, sends nothing. Each lands as `Client.error` at `WARN` with the account, platform, `app`
  (`movies`, `music`, or `account`, the names the iOS apps' errors carry), app version, page,
  error name, message, and stack, cut to fixed bounds and redacted like every other line. The
  page is its path alone: the secret of an invite, reset, or guest link after `#` and a device
  sign-in's code in the query never leave the browser. The SDK request id an error carries is kept as `failedRequestId`, and a playback
  session the app names as `claimedSessionId`, never as `sessionId`, and `lar diagnostics
  sessions` counts only records that name a session, so error reports never crowd sessions out.
  An app sends a repeated error once per 30 s and, after a `429`, nothing until its
  `Retry-After` has passed. The service takes 120 requests at once, then 2 a second, before it
  asks Convex who is calling; then each account 20 reports at once, then one every 10 s, and
  every account together 50 at once, then one every 5 s (about 95 MB a day at the largest
  reports). The rest answer `429` with `Retry-After`, and every 30 s
  `ClientErrors.suppressed` counts them by account (`userId` null for requests refused before
  the account was known). `lar logs --grep Client.error` lists the reports.
- The iOS apps report each cold launch, each open of a movies title or a music album, artist, or
  playlist, and each unexpected error (a crashed screen, an uncaught error, an unhandled rejection)
  to `POST /api/app-events` with the signed-in account's token, in batches logged as `App.launched`,
  `App.screenOpened`, and `Client.error` with the app, its release, and `bundle` (`embedded` for a
  release build, `dev-server` for JavaScript from Metro). A batch holds only numbers and members of
  sets fixed in the code, and the service refuses any other value or field, so no text the app
  read reaches the log: an error names its class from a fixed list (JavaScript's own types, the
  SDK's tagged errors, or `Other`), the route pattern from the app's route list, and each stack
  frame as `{ source, line, column }`. A launch runs from the process start the kernel records to
  the display refresh that first showed Home, an open from the touch that ended the press to the
  refresh that first showed the screen's content; `hitched` marks a refresh that came after one the
  app missed, when the frame may have shown a refresh or more later.
  To read a frame of a release build, check out the release's tag, run `pnpm install
  --frozen-lockfile` and `scripts/ios-release-bundle.sh <app> <dir>`, which builds the JavaScript
  Xcode's Release build compiles and its map, then
  `lar logs --grep Client.error --json | node .agents/skills/verify-media/scripts/symbolicate.mjs <dir>/main.jsbundle.map`.
  The bytecode keeps hermesc's line table, so a `bundle` frame's line and column are a position in
  that JavaScript; the same commit and lockfile give the same bundle in any folder.
- With `OTEL_EXPORTER_OTLP_ENDPOINT` (Compose) or `otlpEndpoint` (NixOS) set to an OTLP/HTTP
  collector, the media service exports traces and logs: library scans, playback negotiation, the
  first HLS segment, seeks, encoder failures and the stages that replaced them, backups and restores, and
  migrations. `docker compose --profile telemetry up -d` starts a local collector that prints
  them (`deploy/compose/otel-collector.yaml`).
- Every log line and export is redacted on the way out: fields named like credentials and values
  shaped like tokens, API keys, Convex admin keys, credential query parameters, and invite codes.
  An invite code is redacted (`/invite/<redacted>`) in any case and after repeated slashes, in
  URL fields such as `http.url`, `url.full`, and `url.query`, in their query parameters such as
  `?redirect=%2Finvite%2F…`, and in absolute URLs and request lines (`GET /invite/…`) in
  messages. Playback URLs carry tickets, so automatic HTTP spans for `/media/` are off as well,
  and so are spans for paths that start with `//`, which a span would read as a host. With OTLP
  on, the console and the retained log keep the same redacted lines.
- Lar sends no analytics. Once a day the media service asks GitHub for Lar's newest release
  (`https://api.github.com/repos/lmdevv/lar/releases/latest`, sent as `User-Agent: Lar` with
  nothing about the install), and admins see a newer one with its notes, its upgrade steps, and
  the `LAR_IMAGE` or flake input that pins it on the account client's Server page and in the iOS
  apps' server settings.
  GitHub sees the install's address. An admin turns the check off with the switch on that page or
  `lar admin updates configure --no-enabled`; `LAR_UPDATE_CHECK=false` in `.env`
  (`services.lar.updateCheck.enable = false` on NixOS) turns it off for the install. The Convex
  backend runs with its beacon disabled.

## Verifying an install

- `scripts/stack-e2e.sh` builds the image and runs the packaged suite against a fresh Compose stack:
  privilege and secret checks, one Convex backend, the owner's sign-in on the core, library, scan,
  direct and HLS playback of a `movies.play.start` ticket, a media restart (streams answer a typed
  `StreamNotFound`, then play again), backup and restore through the media service, the image's own
  `lar` signing in to the core, an upgrade backup, and a lost service key issued again. CI runs it
  on every image change.
- `scripts/nixos-module-e2e.sh` does the same against the NixOS module's own unit on a NixOS host
  (needs sudo and Docker), and checks the sandbox.
- `scripts/check-sandbox.sh` runs the media tests (encoders started, released, and restarted
  with real ffmpeg, library scans, backups, downloads) under the module's system call filter, on
  the module's own Node and ffmpeg, with any denied call killing the process. The module returns
  `EPERM` for a denied call instead, so one in a dependency fails that call rather than ending
  every stream; the check keeps the service from relying on that. CI runs it on every change.
- `nix flake check` evaluates the server, CLI, and Home Manager modules and builds the packages.
