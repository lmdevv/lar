# Lar

Read before planning: `docs/architecture.md`, `docs/decisions/` (ADRs), and `docs/development.md`
for the dev stack, stack suites, and CI.

- **Copyleft code is read-only.** Jellyfin, Silo, Kyoo, Wholphin, Streamyfin, Navidrome, Immich,
  Nextcloud, and Audiobookshelf may be read for ideas; never copy, port, or translate their code.
- **TypeScript:** follow the `coding-standards` skill; this file wins on conflict.
- **Effect 4:** read `LLMS.md` in `.repos/effect-smol` before writing Effect code. If missing,
  clone the version `pnpm-workspace.yaml` pins:
  `git clone --depth 1 --branch effect@<version> https://github.com/Effect-TS/effect .repos/effect-smol`.
- **Never weaken a lint rule to pass checks.** Fix the code or report it.
- **Comments and docs say what the code does now**, not what came before.
- **Focus and shortcuts** in the web apps follow `packages/ui/src/lib/focus-policy.ts`; read it
  before adding a shortcut, an overlay, or a full-screen view.
- **Route loaders** await only the data that decides the layout and start the rest with
  `void query.preload(args)`.
- **Commits:** write the summary in the imperative, with a bullet body for why when it helps. Add
  `Refs:` for known PRs and issues, and keep `Co-authored-by` trailers through rebases and squashes.
- **PRs:** lead with the problem and resulting behavior, then validation. Re-check the title and
  description against the final diff before merging.
