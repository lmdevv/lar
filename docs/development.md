# Development

Working on Lar from a checkout: the per-worktree stack, the test suites that need it, the checks
for deploy and sandbox changes, and how CI is laid out. `AGENTS.md` has the repo rules, surface
scoping policy, and PR standards.

## Set up

```sh
nix develop                  # Node 24, pnpm, ffmpeg-full
pnpm install
scripts/dev-stack.sh up      # Convex backends for this worktree
pnpm dev                     # web on :3001 and Convex dev
pnpm typecheck && pnpm lint && pnpm fmt:check && pnpm test
scripts/stack-e2e.sh         # build the image and test the packaged install
nix flake check              # build the Nix package and evaluate the NixOS module
```

`pnpm --filter @lmdevv/lar build` writes the CLI to `apps/cli/dist/lar.js`.

## The iOS apps

The movies and music apps run on iPhone and iPad. You build them on a Mac with Xcode, then type your
server's address. Follow [the movies app's README](../apps/mobile/movies/README.md) or
[the music app's](../apps/mobile/music/README.md).

## The worktree stack

`scripts/dev-stack.sh up` starts the core's self-hosted Convex backend in Docker, deploys and
configures it, creates the media service's service principal and key, runs the media service's
sign-in boundary alone in a second container, and writes the `.env.local` files. `env` prints the
stack's settings, `down` stops it, and `destroy` removes it. Commit the regenerated
`convex/_generated/`.

`up` links to its worktree from the stack's state directory, under `XDG_STATE_HOME`. `prune` destroys
every stack whose linked worktrees are all gone from disk, and `prune --dry-run` lists them. A
worktree that was moved without leaving a symbolic link, or whose disk is not mounted, counts as gone
until its next `up`. `prune` leaves a stack with no links alone. Remove one with
`LAR_STACK=<name> scripts/dev-stack.sh destroy`. `prune` reads only the links under its own
`XDG_STATE_HOME`, so do not start one stack name under two of them.

`up` creates the containers with memory caps: `LAR_CONVEX_MEMORY` (default `4g`) for the backend and
`LAR_BOUNDARY_MEMORY` (default `512m`) for the sign-in boundary. `0` removes a cap. An existing
backend keeps its cap until `down`.

Ports, the data volume, and the temporary output directory derive from the worktree name. A
backend published on other ports is recreated on `up`, keeping its data. From the base port:

| Offset | Service                                                    |
| ------ | ---------------------------------------------------------- |
| +0     | media service                                              |
| +1     | movies web                                                 |
| +2     | the core's Convex API                                      |
| +3     | its HTTP actions                                           |
| +4     | account client                                             |
| +5     | sign-in boundary, which every stack suite signs in through |
| +6     | music web                                                  |

The stack's backend lifts Convex's 4 MiB/s write limit (`MAX_BYTES_WRITTEN_PER_SECOND`) so
back-to-back test seeds never meet `TooManyWrites`. The image and the NixOS module keep the
default, so product code that writes in bulk must still pace or retry as ADR 0012 says.

## Stack suites

With the stack up:

- `pnpm --filter <pkg> test:stack` for `@lar-media/platform`, `@lar-media/sdk`, `@lmdevv/lar`, and
  `@lar-media/server`.
- `pnpm --filter @lar-media/web-movies exec playwright test`. Each app's Playwright uses `E2E_PORT`,
  else the stack's port for that app (`MOVIES_PORT`, `MUSIC_PORT`, `ACCOUNT_PORT`), else 3011 or 3012. `E2E_GROUP=<group>` runs one of the groups CI runs in separate jobs, each on its own
  stack; the groups are in `apps/web/movies/playwright.config.ts`.
- Migration suites: `docker pull` the `jellyfin/jellyfin:12.2@sha256:…` reference in
  `.github/workflows/ci.yml` and set `LAR_JELLYFIN_DOCKER=1`. Without the image the media suite
  skips the real-Jellyfin case silently, but the web migration spec starts Jellyfin anyway,
  pulling the image or failing.

Repeat runs: `playwright test --repeat-each=20`, and for Vitest, fresh processes that stop at the
first failure: `(for run in $(seq 20); do pnpm test <paths> || exit; done)`. Don't use Vitest's
`--repeats`: every repeat runs against the same `layer(...)`, so it meets the files and counts the
runs before it left, which fails tests without a product bug.

When several worktrees run heavy suites on one host, wrap them with
`scripts/with-compute-slot.sh -- <command>` to bound host concurrency via a shared `flock` pool
(`LAR_COMPUTE_SLOTS`, default `3`) and check Linux `MemAvailable` (`LAR_MIN_FREE_MB`, default
`4096` MiB) outside the lock. Pass `--no-wait` or `--timeout <sec>` to exit `75` when the host is
busy or low on memory.

## The docs site

`apps/docs` is the public documentation site, built with Astro and Starlight: a landing page,
the quick start, installation guides, remote access, backups, settings, the command line, and agent
setup. Its pages are MDX in `src/content/docs`, and
`src/styles/lar.css` gives Starlight the account client's colours and type. The top bar, the
theme button, search, the site navigation on the left, and the mark in the table of contents on
the right are its own components in `src/components`; the bar and search are drawn as the
product's top bar and command menu, and search reads the Pagefind index the build writes, so the dev server lists
and filters pages only.

```sh
pnpm --filter @lar-media/docs dev      # http://localhost:4321, reloading on save
pnpm --filter @lar-media/docs build    # static files in apps/docs/dist, with the search index
pnpm --filter @lar-media/docs serve    # serves that build, search included
```

The pages take the release they install from the package's own version, so a release needs no
edit there. The favicons come from `scripts/brand-icons.sh`.

A push to `main` that changes the site deploys it to https://lar-docs.lmdev.workers.dev, a
Cloudflare Worker that serves `dist` as static files (`wrangler.jsonc`,
`.github/workflows/docs.yml`, with the repository secrets `CLOUDFLARE_API_TOKEN` and
`CLOUDFLARE_ACCOUNT_ID`). `public/_headers` has Cloudflare send the files under `/_astro/` with
`Cache-Control: public, max-age=31536000, immutable`: their names carry a hash of their contents.
`astro preview` sends `no-cache` for every file, so a browser asks for each font, stylesheet, and
script again on every page, which a slow link shows as a page that draws in stages.

A link fetches its page when the pointer rests on it. Over HTTPS, a browser with speculation rules
renders that page ahead and shows it at the click (`experimental.clientPrerender` in
`astro.config.ts`). Over plain HTTP on anything but `localhost` browsers refuse that, and the
fetch saves nothing unless the host lets the page stay fresh for a while.

## Checks for specific changes

- **A new media service setting** goes in `deploy/image/rootfs/app/bin/init`, `deploy/compose`
  (`compose.yaml`, `.env.example`), the root `.env.example`, `nix/module.nix`, `apps/media/README.md`,
  and the docs site's settings page (`apps/docs/src/content/docs/settings.mdx`).
  `scripts/check-deploy.sh` names what is missing.
- **The packaged stack:** `scripts/stack-e2e.sh` builds the image and smoke-tests it.
  `scripts/nixos-module-e2e.sh` does the same for the NixOS module on a NixOS host, and
  `nix build .#checks.x86_64-linux.vm -L` boots the module in a NixOS VM (needs KVM).
- **Convex argv:** after a change to `nix/convex-entry.sh`, the module's Convex container, or
  `deploy/image/argv-secret.c`, run `scripts/check-convex-argv.sh`. It checks that the instance
  secret appears on no command line.
- **Sandbox:** after a change to the media service's file or process handling, its dependencies,
  or the module's sandbox, run `scripts/check-sandbox.sh`. It runs the media tests under the
  module's system call filter in a `systemd-run --user` unit that kills on any denied call.

## Typechecking

Run typechecks through Turborepo (`pnpm exec turbo run typecheck --filter=<pkg>`, `pnpm typecheck`,
or `scripts/changed-packages.sh`) rather than `pnpm --filter <pkg> typecheck` or raw `tsc`, so runs
warm the shared cache for `lefthook` and other worktrees.

## CI

The pre-commit hook runs typecheck and lint on packages affected by staged changes and their
dependents. Pull request CI runs typecheck, lint, and tests on the packages affected by the PR
and their dependents. A root config change selects every package. `scripts/changed-packages.sh`
prints the selected packages. CI on `main` runs everything.

- `check`, and the unit tests of everything but the media service (`--project other` in
  `vitest.config.ts`).
- The media job runs the media service's tests once, in four shards, under the module's system
  call filter (`scripts/check-sandbox.sh`). The few tests that make a namespace, which the filter
  refuses, run outside it in the first shard.
- Stack jobs as matrices: the backend one runs the platform's files in six shards and the other
  packages beside them, the movies one runs each Playwright group, and the music one runs its
  spec files in three groups that `ci.yml` names, with new files in `rest`.
- Vitest's `--shard` splits files by the time each took in CI, from `scripts/test-seconds.json`,
  so the shards of a job take about the same time (`scripts/timed-shards.ts`). A file the list
  lacks counts as one second. When the suites' times have moved, write the list again from a run
  of the whole suite: `gh run view <run id> --log | node scripts/test-seconds.ts`.
- The Nix job, in three parts: the VM test, the VM test of nested backup folders, and every other
  flake check. Each VM test boots an install of its own, which takes minutes.
- Jobs start with `.github/actions/setup`, which restores the pnpm store. GitHub keeps 10 GB of
  caches for the whole repository, so only `main` saves the large ones: the pnpm stores, and the
  CocoaPods and React Native downloads. A pull request starts from `main`'s.
- Two jobs per iOS app. `iOS bundle` exports the production JavaScript bundle on Linux. `iOS
  build` runs `expo prebuild` and an unsigned Debug simulator build on macOS, whose runners can
  queue for half an hour.
- Two jobs per Apple TV app. `tvOS bundle` exports the production bundle on Linux. `tvOS build` is
  an unsigned Release simulator build on macOS.

On a PR, the `changed workspaces` job skips each stack job, the media job, and the Nix job when
the diff does not reach the workspaces they test. `scripts/ios-apps.sh` scopes the iOS jobs:
`iOS bundle` runs for each app the diff affects, and `iOS build` only when the diff can change
the native app, as the script's header lists. `scripts/tv-apps.sh` scopes the tvOS jobs the same
way. A change to TypeScript or CSS alone never builds. `CI passed` fails when any job fails or is
cancelled, and `main` requires it. A new push to a PR cancels its older run.

A PR stacked on another PR's branch runs the fast jobs only: `check`, the unit tests, the iOS
and tvOS bundles, and the `verify-media` skill's tests. Its result is named `Fast checks passed`, which `main`
does not accept, so the PR cannot merge until a push after it targets `main` runs every job. Change
the PR's base before pushing its rebase. If the rebase went first, close and reopen the PR.

A PR to `main` that only stamps a release (`scripts/release-only.sh`) runs `check`, the unit tests,
and the iOS and tvOS bundles. It leaves the stack, media, Nix, and native build jobs to `main`, which runs
them all on the release's commit before the release publishes.

PRs to `main` matching the `paths` in `.github/workflows/image.yml` also run its `build and smoke-test`,
which `main` does not require, so check it yourself before merging.
