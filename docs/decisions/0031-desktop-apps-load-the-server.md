# 0031. The desktop apps load the web clients from the owner's server

- Status: Accepted, 2026-12-08. Amended 2026-12-09: each release attaches the installers.
- Decisions: the owner's, 2026-12-08, which have no D-numbers.

## Context

Lar has a web client and an iOS app for each product (ADR 0020). On a computer, the web clients
run in a browser tab, where a player shares the window with everything else, keyboard shortcuts
compete with the browser's, and a person finds Lar among their tabs instead of in their dock or
taskbar. The owner wants Lar Movies and Lar Music as desktop apps on macOS, Windows, and Linux.

Every address in a web client derives from `window.location.origin` (ADR 0015), so a client works
the same wherever its pages load from. The server already ships the clients, their sign-in, and
their updates. On 2026-12-08 the owner decided:

- Two apps, Lar Movies and Lar Music, each with its own sign-in, as the iOS apps have.
- All three systems.
- The basic app first. Downloads, offline play, a tray, start at login, Chromecast, auto-update,
  a release workflow, and a Nix package come later.
- The apps load the site from the server; they never bundle it.

## Decision

- **Each app is a window onto `<server>/movies/` or `<server>/music/`**, an Electron shell in
  `apps/desktop` with no copy of a client. The shell adds only what a browser can't: the first-run
  setup page that finds the server, the unreachable page, the menu, the window's place, and the
  rules for where a link opens.
- **The setup page reuses the iOS apps' search** (`@lar-media/mobile-core/server`): text without a
  scheme tries https, then http, and the server counts when its health check answers as Lar's.
  A health check that redirects counts as no answer, since the window keeps to one origin. The
  app keeps the origin that answered in `settings.json` in its folder of saved data, and lets it
  go if the window stops the app's page from loading there, as it stops a redirect elsewhere.
- **The server's pages stay in the window; everything else goes to the browser.** The app's own
  client, the account's pages, and the root stay. The account's app picker (`/home`) sends the
  window back to the app's client, since each app is one product. The other product's client,
  other sites, and `mailto:` open in the system browser. Any other scheme opens nowhere. A
  redirect is the server's doing, not a click, so one that leaves the app's pages stops.
- **The server's pages get no Node.** The window runs sandboxed with context isolation. The
  preload exposes the setup calls only to the app's own `file:` pages, and the app answers them
  only from those pages. Permission requests are granted only to the saved server's origin, and
  only the ones the clients use: clipboard writes and full screen.
- **The clients tell a desktop app by its user agent.** Electron's default user agent carries
  `LarMovies/<version>` or `LarMusic/<version>`. The account names the device "Lar Movies on Mac",
  and the clients skip the Cast SDK, which casts only from Chrome.
- **Packages are unsigned for now.** macOS builds are signed ad hoc and not notarized, so the first
  launch needs the Gatekeeper step in `apps/desktop/README.md`. Windows installers are unsigned.
- **Each release attaches the installers** (amended 2026-12-09, the owner's decision).
  `release.yml` packs both apps on all three systems as CI does and puts them on the tag's
  GitHub Release beside the CLI binaries. A failed pack stops npm and the Release.

### Rejected

- **A bundled UI**, the clients built into each app. Every server release would need an app
  release to match, and an app older or newer than its server would call functions the server
  doesn't have. Loading from the server keeps one version of each client, as the browser has.
- **The PWA only.** The clients ship a manifest, and a browser can install them, but an installed
  PWA can't change where links open, keep its own sign-in apart from the browser's, add a native
  menu, or later hold downloads for offline play.
- **Tauri.** It draws pages with each system's own web view: WebKit on macOS, WebView2 on
  Windows, and WebKitGTK on Linux, whose Media Source Extensions and codecs vary by distribution.
  The players would meet three engines, one of them tested nowhere else. Electron runs the same
  Chromium on all three systems, the engine the web clients' tests already use.

## Consequences

- A client change reaches the desktop apps when the server updates, with no app release.
- An app needs its server to start. Without one, it shows the unreachable page with Retry, and the
  later offline downloads will need pages of their own.
- Each app carries its own Chromium, about 280 MB unpacked on Linux, for a window a browser could
  show.
- The shell's tests drive the built apps against a fixture server in CI on all three systems, and
  against a real server when `E2E_LAR_URL` and a person's sign-in are set.
