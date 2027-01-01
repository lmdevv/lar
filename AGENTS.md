# Lar

Lar is an MIT-licensed, self-hosted media platform: movies, TV, and music streamed from the
user's own folders, with one server.

Read before planning: `docs/architecture.md`, `docs/decisions/` (ADRs), and `docs/development.md`
for the dev stack, stack suites, and CI.

## Surfaces and scope

Surfaces: web (account, movies, and music, desktop and mobile browsers, Chromium and Safari),
iOS (movies and music), CLI and MCP, media server, Convex backend, deploy, and docs.

- **Evaluate all surfaces first.** State the inferred scope in one line before designing or
  editing, naming included and excluded clients.
- **Default to sibling parity.** Movies and music features cover web (desktop and mobile) and iOS
  unless platform-specific. Core capabilities cover every relevant client, CLI, and MCP.
- **Clarify ambiguous scope up front.** Ask one short question when target clients are unclear and
  change the design (web-only vs. web and iOS, movies-only vs. movies and music, per-device vs.
  synced setting, or CLI and MCP exposure).
- **Pin down runtime on bugs and propagate scope.** Confirm client, browser or OS, and output path
  before generalizing. Carry the agreed scope into plans, subagent briefs, and PRs.

## Rules

- **Copyleft code is read-only.** Jellyfin, Silo, Kyoo, Wholphin, Streamyfin, Navidrome, Immich,
  Nextcloud, and Audiobookshelf may be read for ideas; never copy, port, or translate their code.
- **TypeScript:** load the `coding-standards` skill first. This file wins where they conflict.
- **Effect 4:** read `LLMS.md` in `.repos/effect-smol` before writing Effect code. If missing:
  `git clone --depth 1 --branch effect@4.0.3 https://github.com/Effect-TS/effect .repos/effect-smol`
  (match the version pinned in `pnpm-workspace.yaml`). Never import from or edit it.
- **Convex functions are plain TypeScript** with `v` validators. Effect lives in the media
  service, contracts, SDK, and CLI.
- **Never weaken a lint rule or add a suppression to pass checks.** Fix the code or report it.
  Casts other than `as const` need a `// SAFETY:` comment.
- **No module mocks.** Test through real seams.
- **Typecheck through Turborepo.** Run `pnpm exec turbo run typecheck --filter=<pkg>` for one
  package, `pnpm typecheck` for the whole repo, or `scripts/changed-packages.sh` for changed
  packages. Avoid `pnpm --filter <pkg> typecheck`, `cd <pkg> && pnpm typecheck`, or raw
  `tsc --noEmit`, which bypass the shared Turborepo cache used by `lefthook` hooks and other
  worktrees.
- **Quote every glob and pattern in a shell command,** as in `--include='*.ts'`. zsh does not run a
  command whose unquoted glob matches nothing, and the empty output looks like no results.
- **Comments and docs say what the code does now**, not what came before;
  `scripts/check-history.sh` enforces it.

## Final replies

- **Answer first.** The first sentence says what the owner asked to know: done, merged, released,
  blocked, or the finding.
- **Stay under 150 words, without tables.** Then give only what the owner must decide or do, and any
  check that failed or was skipped. Files, line numbers, passed checks, and method belong in the PR
  or commit; offer details instead of listing them.

## Web UI

The web apps share one focus policy, `packages/ui/src/lib/focus-policy.ts`:

- **Shortcuts are global.** They yield only to text fields, open menus and dialogs, and the keys a
  focused control uses itself: Enter on any control, Space on a checkbox, switch, or radio, arrows
  on a slider. Space on a focused button plays or pauses; it does not press the button.
- **An overlay that is part of the screen under it keeps its shortcuts.** Spread
  `keepsShortcutsProps` on a full-screen view or a player panel, such as Now Playing or the
  tracks popover; without it, the open overlay turns the screen's shortcuts off.
- **A pointer click leaves nothing focused.** Text fields, sliders, and radio buttons keep the
  focus a click gives them, since typing and arrow keys need it.
- **Focus returns to an overlay's opener only after a keyboard open.** Build overlays on the
  shared wrappers, which apply `useKeyboardFocusReturn`.

Route loaders build on the SDK's kept queries:

- **Route loaders wait only for the data that decides a page's layout.** They start the rest with
  `void query.preload(args)`, and the SDK keeps both live for the page.

## Commits and PRs

- Format: `type(scope): summary`, imperative and lowercase. Types: `feat`, `fix`, `chore`, `docs`,
  `test`, `refactor`, `migrate`, `update`, `perf`, `build`, `ci`. Bullet body for what and why.
- One commit per PR, since its body lands on `main`. Amend it for later changes.
- Add a `Refs:` trailer for known PRs and issues, then `Co-authored-by` trailers for the model
  and tool that contributed (`noreply@anthropic.com` / `noreply@openai.com`). Keep them through
  rebases and squashes.
- Structure every PR description using `.github/pull_request_template.md`, and re-check the title
  and description against the final diff before merging.
- Ask every PR reviewer to answer: "Would you risk your life on these decisions? Score the PR
  from 0 to 10 and rate the merge risk (low, medium, or high)." Reviewers include this score and
  risk in their report, and PR authors carry reported scores into the PR description without
  inventing any.
