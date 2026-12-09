# Lar Movies and Lar Music for the desktop

Two Electron apps for macOS, Windows, and Linux. Each is a window onto its web client on the
owner's Lar server, `<server>/movies/` or `<server>/music/`, so the client, its sign-in, and its
updates all come from the server ([ADR 0031](../../docs/decisions/0031-desktop-apps-load-the-server.md)).
The apps hold no copy of a client.

## Install

Every [Lar release](https://github.com/lmdevv/lar/releases/latest) attaches both apps'
installers, each named for its app, version, system, and architecture:

| System                  | Lar Movies                                          | Lar Music                                          |
| ----------------------- | --------------------------------------------------- | -------------------------------------------------- |
| macOS on Apple silicon  | `lar-movies-<version>-mac-arm64.dmg`, or the `.zip` | `lar-music-<version>-mac-arm64.dmg`, or the `.zip` |
| Windows on x64          | `lar-movies-<version>-win-x64.exe`                  | `lar-music-<version>-win-x64.exe`                  |
| Debian or Ubuntu on x64 | `lar-movies-<version>-linux-amd64.deb`              | `lar-music-<version>-linux-amd64.deb`              |

The release's `SHA256SUMS` lists each file's checksum. On Linux, install the deb with
`sudo apt install ./lar-movies-<version>-linux-amd64.deb`.

The packages are not signed with a developer certificate yet. On macOS the app is signed ad hoc
and not notarized, so Gatekeeper refuses the first launch. Open the app once and close the
warning, then choose Open Anyway in System Settings → Privacy & Security, or clear the quarantine
flag before the first launch:

```sh
xattr -dr com.apple.quarantine "/Applications/Lar Movies.app"
```

On Windows, SmartScreen warns about an unknown publisher: choose More info, then Run anyway.

## How it works

On the first run the app shows its setup page, where a person types the server's address, such
as `nas.tailnet.ts.net`, or pastes any link to it. The app looks for a Lar server there the way
the iOS apps do (`@lar-media/mobile-core/server`), saves the origin that answered in
`settings.json` in its folder of saved data, and loads its client. Later launches open that
server straight away; when it can't be reached, the setup page says so, with Retry and Change
server. The File menu (Windows and Linux, where Alt shows the menu bar) or the app menu (macOS)
has Change Server… too.

The server's pages stay in the window: the app's own client, the account's pages, and the root.
The account's app picker sends the window back to the app's client. The other app's client, other
sites, and email links open in the system browser. The server's pages get no Node access, and
only the app's own setup page can call the app.

- `src/brands.ts`: each app's name, path, ids, and colors.
- `src/main.ts`: the main process, started by `src/movies.ts` or `src/music.ts`.
- `src/navigation.ts`: where each link opens.
- `src/setup/`: the setup page, a Vite and React page over `@lar-media/ui`.
- `icons/`: written by `scripts/brand-icons.sh` from `brand/`.

## Run it

```sh
pnpm --filter @lar-media/desktop dev movies    # or music; builds, then opens the app
pnpm --filter @lar-media/desktop dev music --user-data-dir=/tmp/lar-music   # a fresh first run
```

Electron's package fetches its binary on the first run. On NixOS, where that binary can't run,
point `ELECTRON_OVERRIDE_DIST_PATH` at nixpkgs' Electron of the same major version:

```sh
export ELECTRON_OVERRIDE_DIST_PATH="$(nix build --no-link --print-out-paths nixpkgs#electron)/bin"
```

## Package it

```sh
pnpm --filter @lar-media/desktop build
pnpm --filter @lar-media/desktop package movies         # installers in release/movies/
pnpm --filter @lar-media/desktop package music --dir    # the app folder only, quicker
```

Each run packs for the system it runs on: a dmg and a zip for Apple silicon on macOS, an x64
installer on Windows, and a deb on Linux. CI packs all three on every change and keeps the
installers as the `desktop-installers-*` artifacts of the run. The release workflow packs them
the same way for each `v*` tag and attaches them to its GitHub Release; run it on a branch
(`gh workflow run release.yml --ref <branch>`) to get a release's installers as the
`desktop-*` artifacts of the run, with nothing published.

On NixOS, electron-builder's own fpm can't run, so a deb needs nixpkgs' fpm:

```sh
nix shell nixpkgs#fpm nixpkgs#binutils -c env USE_SYSTEM_FPM=true \
  pnpm --filter @lar-media/desktop package movies
```

## Test it

```sh
pnpm --filter @lar-media/desktop test       # unit tests
pnpm --filter @lar-media/desktop build
pnpm --filter @lar-media/desktop package movies --dir && pnpm --filter @lar-media/desktop package music --dir
pnpm --filter @lar-media/desktop test:e2e   # drives the packed apps against a fixture server
```

With `E2E_ELECTRON` set to an Electron binary, the end-to-end tests run the built folders in
`dist/` with it instead of the packed apps, as on NixOS, under `xvfb-run -a` on a host without a
display:

```sh
E2E_ELECTRON="$(nix build --no-link --print-out-paths nixpkgs#electron)/bin/electron" \
  xvfb-run -a pnpm --filter @lar-media/desktop test:e2e
```

`e2e/real-server.spec.ts` also signs in to a real server and plays a movie and a song when
`E2E_LAR_URL`, `E2E_LAR_USER`, and `E2E_LAR_PASSWORD` are set.
