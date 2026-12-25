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
- **Comments and docs say what the code does now**, not what came before;
  `scripts/check-history.sh` enforces it.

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

## Issues

Maintainers plan and track Lar's work in the private repository `lmdevv/lar-internal`, not in
Linear. This repository's own issues are for public reports.

- **Name the repository in every command**, since `gh` defaults to this public one:
  `gh issue list -R lmdevv/lar-internal --search "<words>"`, and the same `-R` on `gh issue view`,
  `create`, and `comment`. In T3 Code, use the `Lar Internal` project and pass its `projectId` to
  `create_issue`. Without it, the issue is filed here, in public.
- **`ADS-NNN` is an old issue key.** `docs/linear-keys.tsv` in `lmdevv/lar-internal` maps it to the
  issue number. Read it with
  `gh api -H "Accept: application/vnd.github.raw" repos/lmdevv/lar-internal/contents/docs/linear-keys.tsv`.
- **Keep private issues out of public text.** Don't put their numbers, links, or contents in
  commits, branches, PRs, code, or docs. Describe the problem on its own terms. Before you open a PR
  for an issue labelled `visibility:private-only`, ask the owner.
- **Link a PR from the private side.** Comment `closes-on-merge: #<PR number>` on the private
  issue. A workflow there closes the issue once every PR linked this way has merged to `main`.
  Leave the line out when the PR only covers part of the issue.
- File a new issue only when the owner asks for it or approves it.
- Without access to `lmdevv/lar-internal`, work from this repository's issues.

## Commits and PRs

- Format: `type(scope): summary`, imperative and lowercase. Types: `feat`, `fix`, `chore`, `docs`,
  `test`, `refactor`, `migrate`, `update`, `perf`, `build`, `ci`. Optional bullet body for why.
- Add a `Refs:` trailer for known PRs and issues in this repository, then `Co-authored-by` trailers
  for the model and tool that contributed (`noreply@anthropic.com` / `noreply@openai.com`). Keep
  them through rebases and squashes.
- Structure every PR description using `.github/pull_request_template.md`, and re-check the title
  and description against the final diff before merging.
