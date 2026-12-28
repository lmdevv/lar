# Security review

A review of Lar as the code runs: the core's Convex backend, the media service, the web
clients, the CLI, and the two installs. The media service signs in to the core as a service
principal and checks a caller with `core.auth.sessions.current` (ADR 0010); its byte routes admit
only core tickets, and it seals artwork keys under its own service key (ADR 0011). Each finding
says what the risk is, how the code meets it or why it stays, and where the evidence is.

## The Convex instance secret stays off command lines (2026-11-11)

The Convex backend takes its instance secret only as an argument, and `generate_key` derives the
admin key from the same argument. Any local process can read every process's arguments in
`/proc/<pid>/cmdline` (mode 0444), and the admin key gives full control of the core. The pinned
upstream image's entrypoint (`run_backend.sh`) and `generate_admin_key.sh` pass the secret as
that argument.

- **The image** runs both through `deploy/image/argv-secret.c`, an `LD_PRELOAD` shim that swaps an
  `@ARGV_SECRET_FILE` placeholder for the first line of a file before `main` runs, so the kernel's
  copy of the arguments, the one `/proc` shows, holds only the placeholder. It fails closed when
  the file is missing or empty.
- **The NixOS module** does the same. Started with the upstream entrypoint and
  `generate_admin_key.sh`, it would expose the secret to every local user of the host, since the
  container's processes show in the host's `/proc`. The Nix package builds the same shim
  (`lib/media/convex/argv-secret.so`, with no store path, so it loads into the
  container's own glibc). The module mounts it and `nix/convex-entry.sh` into the container, the
  entrypoint keeps the secret in `credentials/instance_secret` on the data volume (creating it on
  first start), and the setup runs `generate_key` through the shim with `podman exec -e`.
- **Evidence.** `scripts/check-convex-argv.sh` (Docker and Nix) runs the pinned image as the
  module does and checks that no host process's command line holds the secret while the
  backend's shows the placeholder, that the backend's environment holds only the file's path,
  and that the shim's `generate_key` gives an admin key the backend accepts. Run against the
  upstream entrypoint instead, the same `/proc` scan finds the secret. The NixOS VM test
  (`nix/vm-test.nix`, "the Convex instance secret is on no command line") checks the module itself
  on a host with KVM.

## Threat model

- One household, self-hosted on a LAN or a tailnet. The Compose install publishes its one port on
  `127.0.0.1` unless `LAR_BIND` says otherwise, and the NixOS module listens on `listenAddress`;
  a media service started directly without `HOST` listens on every interface. No port may face
  the internet (`docs/operations.md`), except through the guest door below.
- The guest door: an install with a guest address (`LAR_GUEST_URL`) may put it on the internet,
  as through Tailscale Funnel. Anyone can reach that address, so it serves guest links only (see
  "The guest door"), and `/mcp` to API keys switched to the internet while an admin lets agents in
  from there (see "Agents from the internet").
- Attackers considered: a stranger who can reach the ports, a signed-in member probing for more
  than their account allows, a child on a shared device trying to leave a restricted account, a
  leaked or over-scoped API key, a hostile Jellyfin or Plex server during migration, crafted files
  in a library (names, links, NFO, media that targets ffmpeg), and someone who reads logs,
  telemetry, a backup, or the web bundle.
- Out of scope: a compromised host or Docker daemon, anyone holding the Convex admin key (it is
  root for the data), and network attackers between devices (plain HTTP; use a tailnet).

## The guest door (2026-12-04)

The guest address faces the internet, so it carries only what a guest's browser opens from a link
(ADR 0007, "The guest address as its own door").

- **Routes.** Caddy serves the guest door to requests for the guest address's host, written with
  or without DNS's root dot (`guest.example.`), as the media service also reads it (lowercase,
  without the root dot, however `LAR_GUEST_URL` writes it). A guest address on the household's own
  host is refused: the media service does not start, naming `LAR_GUEST_URL`, and the NixOS module
  does not evaluate, naming `guestUrl`. Caddy also serves the guest door to every
  request Tailscale Funnel brings, whatever host it names, since Funnel passes a client's `Host`
  on unchecked; it tells its requests apart with `Tailscale-Funnel-Request`, which it sets and
  strips from clients. There Caddy routes only the guest pages, the sign-in route, the playback
  routes, the byte routes, and Convex's sync WebSocket with `/api/query`, `/api/mutation`, and
  `/api/action`, and sends `/` to the guest page; every other household page, the admin pages, the
  other `/api` routes, and Convex's admin, dashboard, deploy, and export routes answer 404. `POST`
  and `DELETE` to `/mcp`, written exactly so in the request line before any decoding (a query may
  follow), go to the media service, which answers 404 there until an admin lets agents in from the
  internet; Caddy answers each such 404, every other method there, and every other spelling of the
  path (`/%6Dcp`, `/MCP`, `/mcp/`), as it answers any other path, with an empty body. With no guest
  address, Funnel's requests all answer 404.
- **Clearing the guest address.** It turns guest links and agents from the internet off, and from
  then on Caddy answers 404 to every request marked as Funnel's, whatever its host. A request that
  still arrives with the old guest host and no Funnel mark is, like any other unknown host, the
  household's door: every page, password sign-in, and `/mcp` for any key. So clearing the address
  does not close a public route the person set up themselves, such as a Tailscale Service, a
  tunnel, or a port forward; remove the forward first.
- **Sign-in.** The sign-in boundary refuses every provider but `guest` at the guest door with
  `forbidden` before it signs a pass, so no password, invite, reset, device code, or tile proof can
  be tried from the internet. Each pass names the door it was signed for, and the core refuses a
  guest-door pass for every provider but `guest` and `apiKey`, so a pass cannot carry another
  provider through either. API keys can be tried there only at `/mcp`, while agents from the
  internet are on. Each try takes from the address's `signIn` budget at the guest door.
- **What stays reachable.** Convex's public functions answer there as on the household's address,
  each checking its caller's session and scope (ADR 0009). A household session token used from the
  internet works as it does anywhere; tokens are bearer credentials, so a stolen one is as good on
  either door. Guests themselves hold only `movies:play` and `music:play` (ADR 0007).
- **Evidence.** `scripts/stack-e2e.sh` checks the image's guest door: its pages, its 404s, a
  password sign-in refused there, and Funnel's header on the household's host.
  `apps/media/src/http/doors.test.ts` and `sign-in-boundary.test.ts` test the media service's side.

## Agents from the internet (2026-12-09)

An admin may let agents reach `/mcp` at the guest address (Admin, Guests, Agents, or
`lar admin agents configure --internet`), and while it is on each person may switch any of their API
keys to it (the key's row or the key form, or `lar auth api-keys set-internet`). Both start off,
and both must be on. A new key is always off; the key form makes it, then switches it.

- **Turning the setting off ends every switch.** As with guest links, each switch records the
  setting's epoch, and turning the setting off moves it on: turned on again, every key is off until
  its owner switches it on again, and the key list shows it off. Switching a key on while the
  setting is off is refused with `conflict`, saying the admin must turn it on first.
- **A restore turns the setting off.** After any restore the setting is off and every key's switch
  reads off, whatever the backup held; an admin turns the setting on and each owner switches their
  keys again. The restore does it in the call that ends the first page of sessions
  (`core/maintenance:endAllSessions`), and a restore whose call fails reports the failure, not
  success. A restore also brings back every API key revoked since the backup was taken, at the
  household's door, as it brings back every other row; revoke them again after restoring.
- **A person opens the server, never a tool.** The setting and a key's switch are commands no agent
  is offered as a tool, whoever signed in (`tool: "never"` in their declaration, shown by
  `lar commands`): `lar mcp` on an admin's own CLI sign-in lists neither, and `apiKeys.create` has
  no switch of its own. This stops an agent that only has the MCP tools, a prompt-injected one
  included, from opening the server and handing out a key that works from the internet. It does not
  stop an agent that also has a shell and the person's CLI sign-in: that agent can run `lar admin
  agents configure` and `lar auth api-keys set-internet` itself, as the person could.
- **Reachable with the setting off.** Nothing more than the guest door above: `/mcp` there answers
  the same empty 404 as any path the guest door does not serve, to every method and body, before
  its `Origin`, body, or key is read. The media service answers it ahead of CORS and the body cap,
  so a preflight, a chunked body, and an oversized one get that 404 too, and Caddy passes on only
  `POST` and `DELETE` there.
- **Reachable with it on.** `/mcp` written exactly so in the request line; a request line that
  writes the whole address (`POST http://<guest host>/mcp`) names the same path and is the same
  request, with the same checks. Every other spelling, the percent-encoded ones included
  (`/%6Dcp`, `/m%63p`, `/%2Fmcp`, `/mcp%2F`, `/mcp%3Fx`, the double-encoded `/%256Dcp`), `/mcp/`,
  `//mcp`, `/MCP`, `/movies/mcp`, and every other path keep
  answering Caddy's own 404, and no other route opens. The media service holds the same line where
  it handles `/mcp`, on the path its router matched: at the guest door, any spelling its router
  reads as `/mcp` but the request line does not write so answers as a path it has no route for.
- **Checks at the guest door, in order.** The setting, as the media service last heard it from the
  core (404 while off); a browser `Origin` other than the household's (403); a bearer token in a
  key's shape (401); the key's entry for this door, opened by redeeming the key with a pass naming
  the guest door, which the core refuses unless the key's switch and the setting are on (401, as a
  made-up key, with a try spent, no session, and no last use noted); one person's request budget
  and requests running at once (429); and, on every request, the core's word that the session holds
  with the same scopes and that the key may still be used from the internet. A key switched off,
  or the setting turned off, is refused on its next request with the same 401, whatever the media
  service has cached; its 404 follows once the media service hears of the setting. A request
  already running then, such as a tool call of up to 10 minutes, finishes; the key's entry closes,
  and its core session ends, once the last such request lets go of it.
- **Checks at the household's door.** As "MCP over HTTP" below, with the entry and its pass for the
  household's door. A key's entries are kept apart by door, so an entry opened from the LAN never
  serves the guest door, and switching a key or the setting off leaves its household use running.
- **Budgets per door.** Every client address has one `signIn` budget at each door, `SignInBudget`
  in the media service: 10 tries at once, then one every 5 seconds. The sign-in boundary spends one
  on every sign-in, and `/mcp` one on every key the core refuses; at the guest door, `/mcp` also
  keeps the try of a key the core accepts when the key's person is past their request budget or
  already holds 8 entries, so cycling keys costs sign-ins. Keys of one person opened at the same
  moment each check for room before any of them is counted, so such a burst keeps no try for the
  ones past the eighth; the address's 10 tries at once still bound how many open together. The per-address limits on `/artwork/`,
  `/api/health`, and `/api/client-config` are kept per door too. The door is Caddy's mark, which no
  client can pick, so nothing done at the guest door spends a household budget. An IPv6 address
  counts as its /64.
- **The client address, per publishing method.** A client that reaches Lar's port itself is its own
  address. Through Tailscale Funnel, a Tailscale Service, or another proxy, Lar's Caddy sees the
  proxy: `127.0.0.1` on NixOS, Docker's bridge for Compose. Trusted through `LAR_TRUSTED_PROXIES`
  (`docs/homelab.md` step 4), Caddy takes the client from `X-Forwarded-For`, which Funnel sets to its
  client's address in place of any the client sent; untrusted, every client of that proxy shares one
  guest-door budget, which allows fewer tries in all but lets one client make the others wait. A client that
  reaches Caddy directly cannot name another address in a header.
- **What one person can do.** At the guest door, across their keys: 120 requests at once, then 2 a
  second, and 8 running at once (429 with `Retry-After` past either). At both doors: 8 live entries
  of their keys (a ninth closes their own oldest, never another person's), 32 entries in all, 16
  MCP sessions per entry, and 10 minutes per tool call.
- **What a stolen internet key can do.** Everything its scopes allow as tools at the guest door,
  from anywhere, until its owner switches it off or revokes it, or an admin turns the setting off;
  each takes effect on its next request. Commands that refuse keys stay refused, among them making
  keys, switching a key to the internet, and the setting itself. A restore and the three import
  commands are household-door tools (`tool: "household"`): a key used from the internet is not
  offered them and calling one answers as an unknown tool. A key with `admin` can still do every
  other admin command, such as managing users and libraries, reading every person's diagnostics and
  logs, and listing the server's folders, so switch only keys whose scopes an agent needs.
- **`media.*` tools.** The tools send them over loopback, so the media service sees the household's
  door and a loopback peer. None of its nine commands decide by either: each is a `commandRoute`
  handler (`apps/media/src/http/command-routes.ts`), which gets the arguments and the caller and no
  request, and the per-address limits cover only `/artwork/`, `/api/health`, and
  `/api/client-config`, which no tool calls. So a key at the guest door gets the answers it gets at
  home from the tools it is offered: `libraries.folders` and `metadata.searchCandidates` (admin or
  manage), and `diagnostics.playback`, `diagnostics.sessions`, and `diagnostics.logs` (each
  person's own unless admin). `backups.restore` and `imports.*` are not offered there.
- **Evidence.** `apps/media/src/mcp/mcp-route.test.ts` (fake core; every spelling of the path
  answered as a missing path byte for byte, the setting on and off), `mcp-stack.test.ts` (real
  core), `backup-stack.test.ts` (a restore of a backup taken with the setting on and a switched
  key: both off after, the key refused at the guest door and served at home),
  `packages/platform/test/core/auth/internetKeys.test.ts` (the core's checks, the epoch included),
  `packages/tools/src/tools.test.ts` (the tool reach), and `rate-limit.test.ts` and
  `doors.test.ts`, each new test shown to fail without its code; `scripts/stack-e2e.sh` and
  `packaged-stack.test.ts` through the image's Caddy: the shut 404 compared byte for byte for a
  preflight, a chunked body, and an oversized one, the root-dot host, every other spelling of the
  path answered as an unserved path with the setting on and off, a switched
  key's read, add, and delete, an admin key without restore or imports at the guest door, the
  setting off then on leaving a key off, an unswitched key's refusal with no session or last use, a
  LAN entry, a key switched off mid-session, forged headers, and Funnel's budgets trusted and
  untrusted, IPv6 included. No client outside a tailnet and no hosted agent (Executor) was run
  against it.

## MCP over HTTP (2026-12-09)

`/mcp` runs commands under the permissions of a manual API key or an OAuth grant (ADR 0030).

- **OAuth on the household address.** The Bearer challenge points clients to
  `/.well-known/oauth-protected-resource/mcp`. Lar registers public clients and requires S256 PKCE.
  Native apps can choose a port for a registered IP loopback callback. The code exchange must
  match the full callback used for authorization. A signed-in person chooses permissions on the account page.
  Client names are self-reported. The guest door serves neither discovery nor approval.
- **Connection lifetime.** Access tokens work only at `/mcp` for up to 15 minutes. Refresh rotates
  both tokens and ends the old core sessions. Concurrent requests with the same refresh token,
  client and resource share one pending rotation. A later replay revokes the grant.
  Refresh expires after 30 days of inactivity. The user's
  chosen expiry caps both lifetimes. Revoking a connection under **API keys** ends its sessions.
- **Request bodies.** Household MCP, registration, token, and revocation POSTs accept chunked
  bodies up to 128 KiB. The media service stops reading at the limit.

- **Doors and origins.** Caddy routes `/mcp` on the household's door, and on the guest door and
  through Tailscale Funnel only as "Agents from the internet" above says. At the household's door
  the media service serves `/mcp` at every spelling its router reads as that path, such as
  `/%6Dcp` and `/MCP`, with the same key check, since there is no switch there to get past. A request with a browser
  `Origin` other than the household's address (`LAR_BASE_URL`) answers 403 before its key is read,
  so a page elsewhere cannot drive a key a browser holds.
- **One refusal.** A missing bearer, one not shaped like a key or MCP access token (a session token included, and a
  key whose prefix or row id is not lowercase, which the core never takes), a key the core
  refuses for any reason, and a key whose session the core will not describe (a service
  principal's) all answer the same 401 challenge for that door, before anything reaches
  the MCP server; the last one's session is signed out and its try is spent. A core that refuses
  the server's own pass (wrong `LAR_TICKET_KEYS`) or does not answer gets 503, and the try is
  given back.
- **Guessing.** Each redemption takes one try from the client address's `signIn` budget at its
  door, the one the sign-in boundary spends, and gives it back when the core accepts the key (at the
  guest door, only while the key's person has room, as above) or does not answer, so only refused
  keys spend it; calls sent at once each spend one before any answer, so more than
  10 first requests at once from one address get 429 for a moment. A key whose entry is open makes
  no redemption, and only a key the core accepted counts toward the 32 entries (8 per person), so
  guesses never close a working key's entry.
- **What the service keeps.** One core session per key and door, by the key's SHA-256, never its text,
  for an hour after its last request; it asks the core about that session on every request and
  forgets it once the session or key has ended. A stop or eviction ends the session on the core. A
  crash leaves it until it expires (30 days, or with the key); the core keeps a key's newest 100
  sessions and ends the oldest at a new sign-in, and an entry whose session was ended that way
  redeems once more on its next request. OAuth access tokens have separate core sessions capped at
  token expiry. The MCP server keeps its transport sessions across refresh for the same grant,
  person, door and scopes. Each tool call uses the core session for the request's bearer token.
- **Time limits.** A tool call that runs 10 minutes, Convex's limit on an action, answers a failed
  result with the code `timeout` and its own request to the core or the media service is
  cancelled, so a hung call cannot hold its `/mcp` request, or the key's entry, open. Ending a
  session never holds a request: an entry closes on a fiber of its own, and a stop waits at most
  2 s for the sign-outs, inside its 5 s.
- **Logs and traces.** The route logs refusals by kind only, never a key, token, header, or tool
  argument, and the last-line redaction knows a key's full `mk_<row id>.<secret>` shape.
- **Evidence.** `apps/media/src/mcp/mcp-route.test.ts` drives the route with the official MCP
  client against a fake core, `apps/media/src/stack/mcp-stack.test.ts` against the real one, and
  `scripts/stack-e2e.sh` and `packaged-stack.test.ts` through the image's proxy.

## Findings and fixes

| #   | Severity   | Finding                                                                                                                                                                                                                                                           | Fix                                                                                                                                                                                                                                                                                                                                                                      | Evidence                                                                   |
| --- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------- |
| 1   | High       | The media service read request bodies whole with no limit (Effect's default), before any check. A few large POSTs to `/api/playback/negotiate`, which needs no sign-in, exhausted its memory.                                                                     | Global middleware limits bodies to 128 KiB, and an artwork upload's to its image limit, read only for a signed-in person who may edit music. Only household MCP and OAuth POSTs accept chunked bodies.                                                                                                                                                                   | `apps/media/src/http/hardening.ts`, `hardening.test.ts`                    |
| 2   | Medium     | The web app was served without a content security policy or hardening headers, with an inline script, while its Convex tokens live in `localStorage`, so any XSS would steal sessions.                                                                            | Every response carries a CSP (`script-src 'self'`, connections only to this origin and `CONVEX_PUBLIC_URL` (any `http:`, `https:`, `ws:`, or `wss:` host when that is unset), `frame-ancestors 'none'`, `object-src 'none'`), `nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, COOP, and a Permissions-Policy. The theme script is `public/theme.js`. | `hardening.test.ts`; the built app ran under the policy with no violations |
| 3   | Medium     | ffmpeg and ffprobe inherited the service's whole environment, including `CONVEX_SELF_HOSTED_ADMIN_KEY` and `LAR_SERVICE_API_KEY`. A media file that exploits a decoder would get the database.                                                                    | The tools run with `PATH`, locale, `TZ`, and the VA-API and oneVPL paths only.                                                                                                                                                                                                                                                                                           | `apps/media/src/media/media-tools.test.ts` runs `env` in place of ffprobe  |
| 4   | Medium     | One member could exhaust the server: remux and audio-only streams had no limit, and a remux ran ffmpeg at disk speed to the end of the file, so every play wrote most of its file into `TRANSCODE_DIR` within minutes (this also threatened ordinary 4K remuxes). | ffmpeg pauses (`SIGSTOP`) once it is `STREAM_BUFFER_AHEAD_SECONDS` (120) ahead of the player and continues when the player catches up.                                                                                                                                                                                                                                   | `apps/media/src/playback/stream-throttle.test.ts`                          |
| 5   | Low–Medium | `FileResolverUnavailable` sent the underlying error to the client, including the absolute path of the file (`FileSystem.stat (/mnt/nas/Movies/…): EACCES`).                                                                                                       | The error carries a fixed reason; the full error goes to the log.                                                                                                                                                                                                                                                                                                        | `apps/media/src/playback/file-resolver.ts`                                 |
| 6   | Low        | Outgoing requests followed redirects without re-checking the host, so the `image.tmdb.org` allowlist and the migration plugins' host guard could be walked to another host (SSRF), and a Plex token could follow a redirect.                                      | The service's HTTP client never follows redirects; a redirect is an unsuccessful response.                                                                                                                                                                                                                                                                               | `apps/media/src/http/outbound.test.ts`                                     |
| 7   | Low        | The scanner read an NFO that linked outside the library root and used it as the title's metadata. A link swapped in after the check remains (see Accepted).                                                                                                       | NFO files are read only when their real path stays inside the root.                                                                                                                                                                                                                                                                                                      | `library-scanner.test.ts` (fails without the fix with "Leaked Title")      |
| 8   | Low        | Playback checked a file's real path against `LIBRARY_ROOTS` and then opened the original path, so a link swapped in between could redirect ffmpeg. A folder swapped above the file remains (see Accepted).                                                        | Playback opens the canonical path it checked.                                                                                                                                                                                                                                                                                                                            | `apps/media/src/playback/file-resolver.ts`                                 |

## Verified without changes

- **Every public Convex function enforces its scope.** The generated wrapper of every command
  checks the caller's scope before the command runs (ADR 0009), and the core's stack suite tests
  access.
- **The media service key and user sessions stay apart:** only a service principal's API key holds
  `media-service`; no role allows it and no command a person calls requires it (ADR 0010).
- **Revocation ends derived sessions:** revoking a key, ending a session, suspending an account,
  or permanently deleting an account ends its tokens on the next call and its playback and radio
  sessions promptly; the media service follows each session it serves through `sessionStatus` and
  `music/radio:access` and refuses ended sessions with `PlaybackSessionEnded`. Suspending bumps
  both `sessionGeneration` and `keyGeneration`, so pre-suspension sessions, refresh tokens, API
  keys, OAuth grants, device grants, device codes, tile approvals, sign-in invites, reset links,
  and guest share links cannot return after reactivation.
- **Path traversal:** the web app's static route resolves inside `WEB_DIST_DIR` after links; HLS
  file names are `init.mp4` or `\d+.m4s` inside the stream's own folder; restore names must match
  `^[^./\\][^/\\]*\.zip$` and resolve inside `BACKUP_DIR`; the scanner follows links only inside
  the root and visits loops once; playback, sidecar subtitles, and local artwork are re-checked
  against `LIBRARY_ROOTS` on use.
- **Burned-in text subtitles** come from library files, untrusted input to ffmpeg and libass. The
  track is converted by ffmpeg into `subtitle.ass` in the stream's own folder under
  `TRANSCODE_DIR`, and a sidecar is read where it is, never changed. The converted track must be
  under 32 MiB and start as an ASS script (`[Script Info]`), or the stream does not start: the
  service reads ffmpeg's output from a pipe and stops it once 32 MiB arrived, holding no more than
  that and one read, and ffmpeg allocates at most 64 MiB in one block (`-max_alloc`), so a script's
  header far past the bound fails to open. The bound also holds fonts a script carries in its own
  `[Fonts]` section, which libass loads. Fonts
  are taken from the file's attachments by stream index only, into files the service names
  (`<n>.font`): a name the file gives never becomes a path. Only attachments typed as fonts are
  taken, at most 64, 32 MiB each and 128 MiB in all, within the probe timeout, and each one kept
  must be a regular file, not a link, that starts as a TrueType, OpenType, or collection font does. The folder goes with the stream. Every
  filter value is escaped for both of ffmpeg's parsers by one function (`filterValue`), and
  nothing from a file, a title or a name, reaches an argument (`burned-text.test.ts`,
  `subtitle-probes.test.ts`, `subtitle-burn-in.test.ts`).
- **Tickets:** every byte route admits only a core ticket and checks its key, purpose, resource,
  and expiry, at most six hours and never after its session (ADR 0011), so a ticket for one file
  or session cannot reach another's stream.
- **Scrub thumbnails** are served only to a ticket for their file, like the stream; the
  route takes a file ID, version, and name that must match `[0-9a-z]` IDs, a base-36 version, and
  `manifest.json` or `<n>.jpg`, and resolves inside `DATA_DIR/trickplay` (`trickplay.test.ts`,
  media stack test "reads chapters and makes scrub thumbnails").
- **Downloads** take a ticket with the download purpose: streaming routes refuse it and download
  routes refuse playback tickets (`wrong_purpose`; `downloads-http.test.ts`). A download
  queues at most one MP4, which stops once every device that asked for it removed the file or lost
  its sign-in, the MP4 being written reserves its space against streams, and a hung run
  fails after ten minutes without output. The MP4 route takes a file ID and a 24-hex-character
  name, must match the ticket's file, and serves only an MP4 the service finished for that file. A
  failure's detail never names a server path.
- **Artwork keys** are AES-256-GCM sealings under a key derived from the media service's own key. `?w=` takes a fixed list; cache names
  are hashes.
- **No user-supplied ffmpeg arguments or paths:** every spawn is built from server-side state; the
  audio track must match a probed track, the start offset is clamped, and nothing runs in a shell.
- **Media command routes** check the bearer token before reading the body and require the
  command's scope (`manage` for metadata search; `admin` for restore and migration), asking the
  core through `core.auth.sessions.current`.
- **Secrets:** the built web bundle holds no service key, admin key, or JWT key
  (searched the built web app for each value); logs and OTLP exports are redacted
  (`observability.test.ts`); backups are `0600` in a `0700` folder; the CLI config is `0600` in a
  `0700` folder, and an environment-only API key is never written to it.
- **Sign-in rate limiting:** Convex Auth refuses an account's password sign-ins with `rate_limited`
  after ten failures, even with the right password, for a while (tried against the dev stack).
  Every sign-in to the core also passes the media service's `/api/auth/sign-in`, which allows one
  client address (an IPv6 /64) 10 sign-ins at once, then one every 5 seconds, from the budget `/mcp`
  spends on refused keys, and relays each with a one-time pass; the core refuses a sign-in without
  one, so none reaches it over `/convex` (ADR 0007).
- **Apple TV setup link (`LocalLinkModule`, `packages/mobile-core/src/tv-setup.ts`):** while an
  Apple TV has no server and is active in the foreground, it opens a one-use TLS 1.2 PSK listener
  (`TLS_ECDHE_PSK_WITH_CHACHA20_POLY1305_SHA256`, `0xCCAC`) using a fresh 32-byte key from
  `SecRandomCopyBytes` shown only in the TV's QR code (`movies://set-up-tv` or
  `music://set-up-tv`) and rotated every 5 minutes. The iPhone refuses any host outside private or
  link-local IPv4 ranges (`10/8`, `172.16/12`, `192.168/16`, `169.254/16`), caps candidate hosts at
  4, requires an exact 32-byte key, and sends no server address and approves no device code until
  the person taps **Set Up** on the confirmation screen. Keys, links, and protocol messages are
  never logged and route params are never sent in error reports. What it does **not** protect
  against: someone in line of sight who photographs the TV's QR code first can connect with that
  one-time key and offer the TV their own server address (though the TV probes the offered server
  as a Lar server and never discloses any existing credentials, since it has none yet).

## Accepted, with reasons

- **CORS allows any origin** on the media service. Every call carries an explicit bearer token or a
  ticket and nothing uses cookies, so another site gains no ambient authority; a fixed
  list would break a separately hosted web app. `/api/health` (release, stream count, acceleration
  mode) is readable by anyone who can reach the port; the core's public `core.server.info` names
  the release too.
- **Tickets last up to six hours** (download tickets 15 minutes) and are verified offline; while
  the media service is disconnected from Convex it cannot learn of revocations, suspensions, or
  account deletions until the ticket expires or reconnection occurs.
- **Account deletion retention and offline limits.**
  - **Offline downloads on devices:** deleting an account deletes its server-side `downloads` rows,
    frees device download quota counters, and revokes all sessions and device grants so the device
    cannot fetch new items or sync. Files already downloaded onto a physical device remain stored
    locally on that device until the app reconnects and reconciles sign-out or the user clears app
    data.
  - **Database backups (`BACKUP_RETENTION_DAYS`, default 14 days):** database exports taken before
    permanent deletion retain the account's snapshot until those archives age out and are pruned.
    Restoring a backup taken before deletion restores the account as of that archive, with
    `endAllSessions` ending all restored sessions and internet agent switches.
  - **Server logs and telemetry (`LOG_RETENTION_DAYS`, default 14 days; `LOG_MAX_MB`, default
    512 MiB total, up to 64 MiB per file):** log files containing opaque user or session IDs age
    out on the log retention schedule and size cap.
  - **In-flight MCP tool calls:** an already-running tool call at `/mcp` (up to 10 minutes) runs
    to completion before its entry closes; the next request fails with 401.
  - **Deletion cleanup records (`accountDeletions`):** store only the opaque `userId`, timestamps,
    stage, and cleaned row count (no username, password, or personal content) so cleanup is
    resumable and verifiable; completed records are swept after 7 days.
  - **Shared resources and original media:** original media files on read-only library mounts are
    never modified or deleted. Shared libraries and shared radio stations stay available with
    management transferred to the server owner, and shared playlists transfer to an active
    collaborator (or a suspended collaborator on non-household shares to keep private shares
    private, else the server owner on household shares); `playlistItems.addedBy` in other users'
    playlists resolves to `null` in responses, while historical `importPlans` retain opaque user
    IDs internally (not returned in responses).
- **Rate limiting in the media service covers only the routes without a token.** `/artwork/*`
  (600 requests at once, then 100 per second) and `/api/health` (60, then 10 per second) have a
  token bucket per client address and answer `429` with `Retry-After` beyond it. Behind a reverse
  proxy every client shares the proxy's address, and forwarded headers are not trusted, so the
  budget is shared there. Token routes are not limited: tokens are 256-bit HMACs, so guessing is
  not the risk, and the body cap, per-account device limit, transcode and remux limits
  (`MAX_CONCURRENT_TRANSCODES`, `MAX_CONCURRENT_REMUXES`), at most two subtitle conversions and two
  artwork resizes at once, a 20 MB cap and 30-second limit on artwork downloads, and throttling
  bound the cost of abuse.
- **Lockouts can be triggered by others:** ten wrong passwords lock that account's password sign-in
  for a while.
- **`LAR_SERVICE_API_KEY` is a Convex deployment variable** (so `configure.ts` can reuse it), which
  means the Convex admin key can read it and therefore open stored migration credentials. The admin
  key already controls all data; exports do not include deployment variables.
- **Segments behind the player stay until the stream closes,** so a stream watched to the end still
  holds about its file's size in `TRANSCODE_DIR`, and free space is checked only when a stream
  starts. Size `TRANSCODE_DIR` for the largest remux you play.
- **The Cast SDK's scripts** come from `www.gstatic.com`, which the content security policy allows
  for scripts, without a scheme: Google's loader fetches its framework over the page's own scheme,
  so an install served over plain HTTP loads it over HTTP, open to anyone on the path to Google.
  Serve Lar over HTTPS (Tailscale Serve, a reverse proxy) to keep it on HTTPS; browsers other
  than Chromium never load it.
- **First-time subtitle conversions are not de-duplicated:** two requests for the same track
  before it is cached convert it twice (at most two conversions run at once). Keyframe scans are
  shared by everyone waiting on the same file.
- **Check-then-open races in the library.** Paths are checked by their real path and then opened
  by name (ffmpeg opens files itself), so someone who can write to a library folder can swap a
  folder for a link between the two. Libraries are mounted read-only to the service, and whoever
  can write them already controls what is played.
- **Registering a library folder** starts a recursive file watch before the folder's first scan
  checks it against `LIBRARY_ROOTS`; only admins can do this, and the scan then fails.
- **Third-party requests for metadata and trailers.** OMDb (with `OMDB_API_KEY`) learns the IMDb
  IDs of the library's titles; the key travels in its query string, so OMDb requests record no
  client span. The CSP's only frame source is `https://www.youtube-nocookie.com`, which a viewer's
  browser contacts only when they open a trailer; its iframe sends the page's origin as referrer
  (YouTube refuses embeds without one), never a path. Person details are queued by `read`
  sessions (`people.requestDetails`), at most one job per person every six hours.
- **Dependency audit** (`pnpm audit --prod`): one high, `braces` ≤ 3.0.3 (stack exhaustion on
  deeply nested glob patterns), reached only through the `shadcn` CLI's globbing at development
  time; no patched release exists. Nothing else.

## How to repeat this review

The generated wrapper of every command checks its scope (ADR 0009), and the core's stack suite
tests access.

```sh
scripts/dev-stack.sh destroy && scripts/dev-stack.sh up
pnpm --filter @lar-media/platform test:stack   # the core's stack suite
pnpm test                                     # hardening, outbound, media tools, throttle, scanner
pnpm audit --prod
VITE_PLATFORM_URL=http://127.0.0.1:<core-port> pnpm --filter @lar-media/web-movies build && grep -rlF "<secret value>" apps/web/movies/dist
curl -sI http://127.0.0.1:<media-port>/       # security headers
```
