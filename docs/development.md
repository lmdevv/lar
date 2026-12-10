# Development

Working on Lar from a checkout: the suites that need the worktree stack, the docs site, and the
checks CI leaves to you.

## The worktree stack

`scripts/dev-stack.sh` runs the per-worktree stack; its header lists the commands and the ports.
Commit the regenerated `convex/_generated/`.

Product code that writes in bulk must pace or retry: installs keep Convex's 4 MiB/s write limit,
which the dev stack lifts (ADR 0012).

## Stack suites

With the stack up:

- `pnpm --filter <pkg> test:stack` for `@lar-media/platform`, `@lar-media/sdk`, `@lmdevv/lar`, and
  `@lar-media/server`.
- `pnpm --filter @lar-media/web-movies exec playwright test`. Each app's Playwright uses `E2E_PORT`,
  else the stack's port for that app (`MOVIES_PORT`, `MUSIC_PORT`, `ACCOUNT_PORT`), else port
  3011 or 3012. `E2E_GROUP=<group>` runs one of the groups CI runs in separate jobs, each on its
  own stack; the groups are in `apps/web/movies/playwright.config.ts`.
- Migration suites: `docker pull` the `jellyfin/jellyfin:12.2@sha256:…` reference in
  `.github/workflows/ci.yml` and set `LAR_JELLYFIN_DOCKER=1`. Without the image the media suite
  skips the real-Jellyfin case silently, but the web migration spec starts Jellyfin anyway,
  pulling the image or failing.

## The docs site

```sh
pnpm --filter @lar-media/docs dev      # http://localhost:4321, reloading on save
pnpm --filter @lar-media/docs build    # static files in apps/docs/dist, with the search index
pnpm --filter @lar-media/docs serve    # serves that build, search included
```

`serve` sends `no-cache` for every file, so judge how fast pages load on the deployed site.

## Checks to run yourself

- **The packaged stack:** `scripts/stack-e2e.sh` builds the image and smoke-tests it.
  `scripts/nixos-module-e2e.sh` does the same for the NixOS module on a NixOS host, and
  `nix build .#checks.x86_64-linux.vm -L` boots the module in a NixOS VM (needs KVM).
- **Convex argv:** after a change to `nix/convex-entry.sh`, the module's Convex container, or
  `deploy/image/argv-secret.c`, run `scripts/check-convex-argv.sh`. It checks that the instance
  secret appears on no command line.
- **Before merging:** `main` does not require `.github/workflows/image.yml`'s `build and
  smoke-test`; check it on a PR it runs on.
