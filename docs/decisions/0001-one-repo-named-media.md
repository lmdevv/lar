# 0001. Merge both products into one repo named [media]

- Status: Accepted, 2026-11-03. Done 2026-11-15: the music port deleted `legacy/music`; its
  history stays in `git log`, and its last tree is at `bd7462a7`. Amended 2026-12-03 and
  2026-12-04 with the rename to Lar.
- Decisions: D08, D09, D10

## Context

[movies] and [music] grew in two repos, `lmdevv/movies` and `lmdevv/music`. They now share one
server, one database, and one sign-in (ADR 0002), so they need one repo. The two codebases also
collide. Both claim port 8080, `/data`, `/media/*`, and `/invite/:code`, and both define Convex
tables named `users`, `authSessions`, `invites`, `apiKeys`, `libraries`, and `jobs` with different
shapes.

`lmdevv/movies` has 92 pull requests. `lmdevv/music` has 81 commits on `main`, and its commit
messages refer to its own pull requests as `#N`.

## Decision

- The working name is `[media]` until a later rebrand.
- The repo is `lmdevv/media`. It is `lmdevv/movies` renamed on GitHub, so its 92 pull requests stay
  native.
- Names follow the repo:
  - Workspace scope `@media/*`.
  - CLI binary `media`.
  - Image `ghcr.io/lmdevv/media`.
  - Environment prefix `MEDIA_`.
  - Movies' service package `@movies/media` becomes `@media/server`.
- Music's history is rewritten with `git-filter-repo` into `legacy/music/`.
  - Every `#N` in a music commit message becomes `lmdevv/music#N`, so the reference still links.
  - Each rewritten commit gets an `Original-commit: lmdevv/music@<sha>` trailer.
- After the import, `lmdevv/music` is archived on GitHub. It is never deleted.
- Locally, one codebase lives at `~/Projects/media`, synced with `lmdevv/media`.
  - The local music clone, empty `*-wt` folders, and other leftovers are removed only after the
    import is verified.
  - Merged remote branches are deleted. Unmerged ones get a look first.

## Consequences

- `git log -- legacy/music` shows music's full history with its original authors and dates, and
  each commit names the music commit it came from.
- Old music code stays in `legacy/music/` and stays runnable until its port lands (ADR 0002).
- Every package, setting, and binary is renamed once, in phase 2. Docs and scripts that say
  `movies` change with that rename.
- The `[media]` name is temporary. A rebrand later is another rename of the same kind.

## Alternatives rejected

- A new repo for the merged product. Movies' 92 pull requests would no longer be native to it.
- Deleting `lmdevv/music`. Rewritten references point at it, so it is archived instead.

## Edge cases settled

- A reference that already names a repo, such as `owner/repo#N`, is not rewritten again.
- Local folders are removed only after the import is verified. The import PR is not enough on its
  own.
- An unmerged remote branch is never deleted unread.

## The rename to Lar (amended 2026-12-03)

The product is named Lar, the rebrand the consequences above expect (ADS-443). Its names replace
the ones above in stages:

- The workspace scope is `@lar-media/*`, and the root package is `lar`. Not `@lar/*`: npm's `lar`
  scope and GitHub's `LAR` account belong to others, and `lar-media` is free on both. The server keeps its folder,
  `apps/media`, which names its role.
- The CLI binary is `lar`, published as `@lmdevv/lar` (ADR 0021).
- Clients keep their names under `lar`. The browser holds the IndexedDB database `lar` and its
  `lar.*` keys, and the iOS apps hold `lar.*` keychain keys and share the group `dev.lmdevv.lar`.
  The iOS apps are `dev.lmdevv.lar.movies` and `dev.lmdevv.lar.music`, renamed before the App
  Store fixes their ids, and their URL schemes stay `movies` and `music`. Nothing reads the old
  names, so every client signs in once more, and the iOS apps install as new apps beside the old
  ones.
- The environment prefix is `LAR_`, from 2026-12-04 (ADR 0016).
- The repo is `lmdevv/lar`, renamed on GitHub, which sends the old URLs to it. The image is
  `ghcr.io/lmdevv/lar`. The demo libraries' images keep the names they were published under.
- A Compose install is the project `lar`, its service `lar`, and its volumes `lar-data` and
  `lar-transcode`. The image's user is `lar`, with uid 1000 as before, so files in a volume keep
  their owner. The media service's own names inside the image stay: its s6 service and bundle
  (`media`, `/app/media`), its state (`/data/server/media`), its key, and its settings file
  (`media.env`).
- The NixOS module is `services.lar`, with units, user, and folders named `lar-*` (ADR 0029).
- Nothing reads the old names. An upgraded install takes one-time steps, which
  `docs/operations.md` ("From 0.11 or earlier") lists: a Compose install copies its data volume
  into the `lar` project's with `deploy/compose/copy-media-data.sh`, and a NixOS host renames
  its options and gives its folders to the new user once.
