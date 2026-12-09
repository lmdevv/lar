# Lar Movies and Lar Music for the desktop

Two Electron apps for macOS, Windows, and Linux. Each is a window onto its web client on the
owner's Lar server, `<server>/movies/` or `<server>/music/`, so the client, its sign-in, and its
updates all come from the server ([ADR 0030](../../docs/decisions/0030-desktop-apps-load-the-server.md)).
The apps hold no copy of a client.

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
installers as the `desktop-installers-*` artifacts of the run.

The packages are not signed with a developer certificate yet. On macOS the app is signed ad hoc
and not notarized, so Gatekeeper refuses the first launch. Open the app once and close the
warning, then choose Open Anyway in System Settings → Privacy & Security, or clear the quarantine
flag before the first launch:

```sh
xattr -dr com.apple.quarantine "/Applications/Lar Movies.app"
```

On Windows, SmartScreen warns about an unknown publisher: choose More info, then Run anyway.

## Install it on NixOS

The flake's `lar-movies` and `lar-music` packages (`nix/desktop.nix`) build each app's folder from
this one and run it with nixpkgs' Electron, with a launcher entry and an icon. To try one once:

```sh
nix run github:lmdevv/lar#lar-movies    # or #lar-music
```

To install them, add them to a configuration that has Lar as the flake input `lar`:

```nix
environment.systemPackages = [
  inputs.lar.packages.${pkgs.stdenv.hostPlatform.system}.lar-movies
  inputs.lar.packages.${pkgs.stdenv.hostPlatform.system}.lar-music
];
```

Those run the Electron of the nixpkgs that Lar's `flake.lock` pins, which can be a major version
behind the `electron` in this folder's `package.json`. With `overlays.default`, `pkgs.lar-movies`
and `pkgs.lar-music` run the system's own Electron instead. Each app keeps its saved data in
`~/.config/Lar Movies` or `~/.config/Lar Music`, as the deb does.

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
