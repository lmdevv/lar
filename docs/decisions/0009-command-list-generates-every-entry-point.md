# 0009. Declare each action once and generate its Convex function and clients

- Status: Accepted, 2026-11-03. Amended 2026-11-04 with the generator's layout, and again on
  2026-11-04 with `refusesKeys` and with the SDK target. Amended 2026-11-09 with the movies
  commands, and 2026-11-13 with the music commands. Amended 2026-11-24 with artist credits, and
  2026-12-27 with `background`.
- Decisions: D23

## Context

Both repos list user actions in one place, in different ways.

- Movies lists each action in `@movies/contracts/commands` with Effect Schema args and results. The
  Convex functions are written by hand with `v` validators, and
  `packages/backend/test/registry.test.ts` checks that the two sides describe the same wire
  values. The SDK, CLI, and command menu are generated from the list.
- Music's `packages/commands` holds a registry, and `packages/backend/convex/commands.ts` runs it
  through two string dispatchers that take `args: v.any()`. Convex never sees the real arguments,
  so it cannot validate them, and every action shares one function's logs and metrics.

## Decision

- Every user, client, or agent action is declared once in `packages/commands`. A declaration names
  the command, its kind, its required scope, a summary, and its args and result as `v` validators.
- A generator emits, for each command:
  - one real Convex function, such as `api.music.playlists.create`,
  - the SDK method,
  - the CLI command,
  - the command-menu entry,
  - the agent skill's reference.
- Convex runs no Effect runtime.
- Crons and functions that only other Convex functions call stay plain internal Convex functions.
- Calls the server makes, such as scanner callbacks and job claims, are public Convex functions that
  check the `media-service` scope of the server's API-key session (ADR 0010). An internal function
  cannot be called from outside Convex, so these cannot be internal. They are not commands.

## Consequences

- Each command gets Convex argument validation, its own logs, and its own metrics.
- Adding an action is one declaration plus its handler. The SDK, CLI, command menu, and skill
  reference follow from the generator, so they cannot drift from the backend.
- Convex functions stay plain TypeScript, as `CLAUDE.md` requires.

## Alternatives rejected

- Music's string dispatcher with `v.any()` args. It loses Convex argument validation and
  per-function logs and metrics.
- An Effect runtime inside Convex. Effect stays in the server, contracts, SDK, and CLI.

## Edge cases settled

- A command's required scope is part of its declaration (ADR 0005), so every generated entry point
  checks the same scope.
- Internal functions and server-only functions never appear in the SDK, the CLI, or the command
  menu.
- Commands live in a domain group, such as `music.playlists`, which is the light seam for later
  products (ADR 0002).

## Layout (amended 2026-11-04)

The first generator settled how declarations, outputs, and checks fit together.

- A declaration lives in `packages/commands/src/<domain>.ts`, such as
  `query("core.server.info", { summary, scope, args, result })`. The name is the domain, the
  module path, and the function, so `core.server.info` is the Convex function `core/server:info`.
- `pnpm --filter @lar-media/commands generate` refuses a declaration with no scope, an unknown scope
  or kind, `v.any()`, an optional result, a summary that is not one line, or a name that is
  duplicated, malformed, or a reserved word. It names every refusal and writes nothing.
- Each output is a folder the generator owns. It deletes a generated file that no command writes
  anymore. A file it did not write stops it, and it deletes nothing it did not write.
  - `packages/platform/commands/` holds one contract per Convex module, with the module's
    validators, a `Handlers` type, and `register`. It also holds the caller scopes and
    `refs.ts`.
  - `apps/cli/skills/lar/references/<domain>.md` is the skill's reference for each domain.
- The Convex module at the command's path, such as `packages/platform/convex/core/server.ts`, is
  hand-written and calls its contract's `register`. A module can hold commands, internal
  functions, and server-facing functions side by side.
- A missing, extra, or mistyped handler fails `tsc`. `refs.ts` checks each command's `api`
  reference, so a missing module or a stale `convex/_generated` also fails `tsc`.
- Lint bans the public `query`, `mutation`, and `action` builders in `packages/platform/convex/`,
  so every public function goes through a contract's `register` and its scope check. The
  server-facing functions get their own guarded builder when the server moves onto the core.
- The scopes are `public`, `signed-in`, and the credential scopes in
  `packages/commands/src/scopes.ts`, which start with `account` (ADR 0004). A scoped command's
  handler receives the caller from the sign-in interface in `convex/core/auth/caller.ts`:
  `requireCaller` for a query or mutation and `requireActionCaller` for an action, which has no
  `db`. Every handler's `ctx` lacks `auth`, so a handler can learn its caller only from that
  argument.
- `pnpm --filter @lar-media/commands check` runs in the pre-commit hook and in CI's `check` job on
  every change. It fails on a stale, missing, or leftover output in any package.
- `generate` also runs `convex codegen` when the worktree has a dev stack. A command in a new module
  needs one more run after its module is written, and `refs.ts` fails `tsc` until then.
- The SDK, CLI, and command-menu outputs each add one target: a folder and the function that
  writes it.

Rejected for this layout:

- Generated Convex modules at the command's path that call hand-written `*.handlers.ts` files. A
  module could not hold internal or server-facing functions, and finding generated files among
  hand-written ones needs a marker scan.
- A drift test that runs only through the package graph, with `@lar-media/commands` depending on
  every package it writes into. Every declaration edit would typecheck the old CLI and its
  dependencies, and the check would run only where the graph routes it.

## Refusing API keys (amended 2026-11-04)

- A declaration can set `refusesKeys: true`. The generated function then passes the caller
  through `refuseKeys` in `convex/core/auth/caller.ts`, which refuses an API-key session with
  `forbidden` even when the key holds the scope. The skill reference prints "API keys: refused".
- `check` refuses `refusesKeys` on a `public` command, which has no session to refuse.
- A command sets it when it makes something that would outlive a leaked key's revocation: a key,
  a device sign-in, a user, a link, a role change, a handover, or a new username or password
  (ADR 0004). `core.auth.apiKeys.create` and `core.auth.deviceCodes.approve` moved their
  hand-written checks onto it.
- The sign-ins that make or reset an account (`setup`, `invite`, `reset`) are Convex Auth
  providers, not commands, like the other sign-ins (ADR 0004). The generator writes nothing for
  them.

## Changes a page asks about (amended 2026-12-27)

A web app asks before its page closes while a change a person made waits for the server.

- Every mutation and action counts as a person's change, so a new command is one without saying so.
- Two kinds do not count: a command that only reads, and one declared with `background: true`. The
  generator writes `background` into the SDK's declaration for both.
- A command sets `background` when an app sends it on its own, at least sometimes: playback
  positions and listening reports, Connect reports, session heartbeats, a device's own
  registration, and the moves a player also makes by itself (`music.queue.jump`,
  `core.together.control`).
- A command also sets it when closing the page loses nothing a person keeps: one that answers a
  ticket to play or download, which serves only the page that asked, or a media command such as
  `imports.preview`. `music.radio.play` lists the station as recent too, but a page that closes
  before the ticket arrives never played it.
- `packages/commands/test/core.test.ts` lists every command that sets it.

## The SDK target (amended 2026-11-04)

The SDK target settled how one declaration becomes a method in `/effect`, `/promise`, and `/react`.

- **What the generator writes.** `sdkTarget` owns `packages/sdk/src/platform/generated/` and writes
  one file, `commands.ts`. For each command it holds a private declaration with the Convex
  function's path and Effect schemas for its arguments and result, rendered from the same parsed
  validators as the platform contract. It exports two trees nested by name, `effectMethods` and
  `promiseMethods`. Each leaf carries the command's summary, kind, scope, and `refusesKeys` as
  JSDoc, so the method's hover shows them.
- **One method per command, one call path.** Each tree takes a builder from
  `packages/sdk/src/platform/`, and every leaf is `method.query(...)`, `method.mutation(...)`, or
  `method.action(...)`. The builders are hand-written, so call policy has one owner: arguments are
  encoded before they leave (`InvalidArgs`), results are decoded (`ProtocolError`), and queries get
  `watch`. The generated file holds no policy.
- **Value mapping.** `v.number()` is `Schema.Finite`, so a non-finite answer is a protocol error.
  `v.id("t")` is a string branded `Id<t>`, so an ID from one result passes into another command's
  arguments and an ID of the wrong table does not type-check. `v.int64()` is `Schema.BigInt` and
  `v.bytes()` is an `ArrayBuffer`. An optional field is an absent key. Arguments must encode to a
  JSON object, so a command that takes an `int64` or `bytes` argument fails the SDK's `tsc` until
  the transport carries Convex values. No command takes one today.
- **Errors.** Calls fail with `PlatformError`, the contracts' tagged errors without
  `StaleRevision`, plus `TransportError` and `ProtocolError`. The platform never sends
  `stale_revision`, so the client turns one into `ProtocolError`. A session without the command's
  scope gets `Forbidden`. An ended session gets `Unauthenticated`.
- **Sign-in.** The platform client reuses the session engine in `auth.ts`
  (`Auth.makeEngine`): refresh, stalls, reconnects, and sign-out. A command that comes back
  `Unauthenticated` asks for one forced refresh, so a session ended elsewhere reads signed out at
  once (D51, ADR 0021). The engine signs in with a
  provider and its params. `Auth` keeps its movies credentials and public interface over it. The
  platform client sends `password` with `{ username, password }`, `apiKey` with `{ key }`, and
  polls `deviceCode` with `{ deviceCode }`, which answers `pending` or `denied` until a session
  approves the code (ADR 0004). The account sign-ins are credentials too: `setup` with
  `{ username, password }`, `invite` with `{ code, username, password }`, and `reset` with
  `{ code, password }` (ADR 0003).
- **Beside the movies client.** The platform client opens its own connection and session, so an
  app or the CLI can hold both clients until movies moves onto the platform. Phase 4 deletes the
  movies client (`movies.ts`, `movies-client.ts`, `device-login.ts`, `QueryWatch.make`,
  `MoviesProvider` and its hooks, `createMovies`), the movies credentials in `auth.ts`, and the
  SDK's use of `@lar-media/contracts/commands`. Movies commands then appear as
  `platform.movies.*` from the same generator.
- **One sign-in on the web.** Clients that store their session under one key share it.
  `createPlatform` and `PlatformProvider` default to `lar.session`, so every web client on one
  origin shares one sign-in (ADR 0020).

Rejected for the SDK target:

- One generated data tree, with each entry point's methods derived by a recursive mapped type and
  a runtime walk. The walk's result needs an unchecked assertion, which lint refuses, and the walk
  types its leaves with `object` or `unknown`, which lint also refuses. Two generated trees cost a
  few bytes per command and need no assertion.
- Emitting `v` validators into the SDK and checking values with a hand-written walk over them. It
  parses by hand where the SDK parses with Effect Schema, and the CLI needs schemas to read flags.
- Methods keyed by name, such as `client.query("core.server.info", args)`. The caller picks the
  kind, and no method has its own hover.
- A copy of `Auth` for the platform. Every refresh fix would land twice.

## The movies commands (amended 2026-11-09)

The movies port declares old movies' actions as the `movies` domain, so the core serves them and
the same generator run writes every entry point.

- **Where they live.** The declarations are in `packages/commands/src/movies.ts`, beside
  `core.ts`, each with a `movies:read`, `movies:play`, or `movies:edit` scope (`domain-scope` in
  `check.ts` refuses anything else). Their handlers are in `packages/platform/convex/movies/`.
  `people.ts` and `metadata.ts` hold commands beside the server functions the scanner and
  metadata jobs call, as the layout above allows.
- **What one run writes.** One `pnpm --filter @lar-media/commands generate` writes a contract per
  movies module under `packages/platform/commands/movies/`, `platform.movies.*` in the SDK's
  `/effect`, `/promise`, and `/react` entry points, the `lar movies` group of the CLI, and
  `apps/cli/skills/lar/references/movies.md`. A second run writes nothing.
- **What came over.** Home rows, the title list with its filters, genres, search, similar
  titles, a title with its seasons, episodes, versions, and credits, the next episode, a person
  and people search, collections, the caller's list, continue watching and history, marking
  watched, starting playback, progress reports online and offline, and metadata match, refresh,
  and edits. Profiles, rooms, playback sessions, the active-playback list, and token renewal do
  not: a person replaces a profile (ADR 0003), group sessions replace rooms (ADR 0017), and a new
  start replaces renewal (ADR 0011). Searching TMDB for match candidates runs on the server, not
  in Convex, and moves with the server's adapters.
- **Old words beside the new.** `lar movies ...` reaches the core. The old movies server's
  words stay at the top level of `media` (`media search`, `media play`) until the CLI folds onto
  the core, and the skill names a reference for each.
- **One paginated query per call.** Convex runs one paginated query in each function, so a list
  that must keep one order across many containers, such as the title list across libraries,
  pages one household-wide index and decides each row's access, rather than merging one range
  per container (ADR 0005).

## The music commands (amended 2026-11-13)

The music port declares old music's actions as the `music` domain, in place of old music's two
string dispatchers that took `v.any()` arguments (D23).

- **Where they live.** The declarations are in `packages/commands/src/music.ts`, each with a
  `music:read`, `music:play`, or `music:edit` scope. Their handlers are in
  `packages/platform/convex/music/`, one module per group: `library`, `albums`, `artists`,
  `tracks`, `playlists`, `likes`, `history`, `queue`, `lyrics`, and `play`. One
  `pnpm --filter @lar-media/commands generate` writes a contract per module under
  `packages/platform/commands/music/`, `platform.music.*` in the SDK, the `lar music` group of
  the CLI, and `apps/cli/skills/lar/references/music.md`. A second run writes nothing.
- **What came over.** Home, the album, artist, and song lists, search, an album and its songs, an
  artist with their top songs and albums, playlists with sharing, likes, history, the queue with
  shuffle, repeat, and autoplay, lyrics, and starting playback. Old names map one to one, but for
  these:

  | Old music                              | Core                                                  |
  | -------------------------------------- | ----------------------------------------------------- |
  | `library.home`, `search`               | `music.library.home`, `music.library.search`          |
  | `albums.get`                           | `music.albums.get` and `music.albums.tracks`          |
  | `artists.get`                          | `music.artists.get` and `music.artists.albums`        |
  | `playlists.get`                        | `music.playlists.get` and `music.playlists.items`     |
  | `playlists.rename`, `playlists.update` | `music.playlists.update`                              |
  | `playlists.delete`                     | `music.playlists.remove` (`delete` is reserved)       |
  | `playlists.add`, `remove`, `move`      | `music.playlists.addTracks`, `removeItem`, `moveItem` |
  | `likes.list`, `likes.page`             | `music.likes.list`, a page at a time                  |
  | `playback.play` without a device       | `music.queue.play`                                    |
  | `playback.jump`, `shuffle`, `repeat`   | `music.queue.jump`, `shuffle`, `repeat`               |
  | `stream.url`                           | `music.play.start`, a personal ticket (ADR 0011)      |
  | the plays of `playback.report`         | `music.play.report`, once per start                   |
  | the plays of `devices.reconcile`       | `music.play.reportOffline`                            |
  | `links.get` of a song                  | `music.tracks.get`: its title, album, and album id    |

- **What did not.** Remote control and moving playback between devices (`playback.state`,
  `position`, `pause`, `resume`, `next`, `previous`, `seek`, `volume`, `transfer`, `report`'s
  position, `devices.*`) come back with Connect in phase 6 (D62), and jams with group sessions
  (ADR 0017). Libraries, jobs, accounts, keys, people, invites, downloads, and server settings
  are the core's already. `links.get` built a path a client can build itself from an id, and
  answered the title beside it: an album's, an artist's, and a playlist's come from
  `music.albums.get`, `music.artists.get`, and `music.playlists.get`, and a song's, with the album
  it opens, from `music.tracks.get`, which iOS's "Add to playlist" sheet shows. LRCLIB lookups
  came with the lyrics job (p5-lyrics, ADR 0012): `music.lyrics.get` answers old music's
  `TrackLyrics` cases (none, instrumental, pending with its fallback, and synced or plain from
  the song's files or LRCLIB), `music.lyrics.backfill` is old music's `lyrics.backfill`, and
  `music.lyrics.status` and `music.lyrics.configure` are the `remoteLyrics` half of old music's
  `server.settings` and `server.update`, owners and admins only through `can()`
  (`configureLyrics`).
- **Lists page.** Every list that can grow pages with an exact cursor, which old music's merged
  lists and its whole-album, whole-playlist, and whole-queue answers did not: a Convex call reads
  at most 16 MiB, and 2,000 songs at their bound would pass it. So an album's songs, an artist's
  albums, a playlist's entries, and the queue's entries are their own paged commands beside the
  one that shows the album, artist, playlist, or queue. The song, album, and artist lists merge the
  libraries the caller may read, as old music's did after ADS-112, with `take` on each library's
  own index and one exact cursor of their own in place of `paginate` (ADR 0005).
- **Songs in, a call at a time.** `music.queue.add`, `music.playlists.create`, and
  `music.playlists.addTracks` take up to 2,000 songs and read and decide as many as one call can
  pay for, songs from many libraries costing each library's grants. A call that cannot take them
  all answers the rest in `rest`; the client sends them again, to the queue with `afterItemId`
  naming the last entry the call before added, so the songs keep their order whether they go next,
  last, or into an empty queue. The other commands that take songs (`music.queue.play`,
  `music.play.reportOffline`) still take all of them or refuse with `invalid_args` before they
  write.
- **Per-person tables.** `playlists`, `playlistItems`, `likes`, `plays`, `listens`, `playQueues`,
  and `playQueueEntries` are in `music/schema.ts`, written only through the music store
  (`music/write.ts`), which bounds each document and charges the call's meter, and which the
  `media/music-writer` lint rule enforces. Old music's `playlistShares` and playlist visibility
  are the core's grants (ADR 0005). A playlist holds at most 2,000 entries and a queue 1,000, as
  in old music; likes, plays, and listens grow without limit, so their lists page and each write
  reads and writes a row or two. `listens`, the listening log, keeps a row for every start of a
  song, written once when the start ends, with the song's names copied into it.
- **The queue is a row per entry.** Old music kept a person's queue as one array that every
  command rewrote. Each entry is now its own row with an order key between its neighbours and a
  unique tie, and `listOrder` keeps the order before shuffle, so an add, a move, or a remove
  writes the entries it changes and the queue row, never the whole list. When the keys around an
  insert or a move sit too close to split, the queue renumbers, at most its 1,000 entries; an add
  renumbers before it reads its songs, so the songs take what the renumber left of the call and
  the call never renumbers after it read them. A playlist's move renumbers at most its 2,000
  entries the same way and reads no songs, and adding to a playlist appends, which never
  renumbers. Every queue command is
  one serializable Convex mutation, so two sessions of one person adding, moving, and removing at
  once each see the other's committed entries: none is lost or duplicated, and both read the
  same order. Replacing the queue moves the queue's `generation` and writes only the new entries;
  the old ones are deleted in scheduled pages, and reads see only the current generation. Where
  playback is and on which device stays with the player until Connect: `music.queue.jump` tells
  the queue which entry plays.
- **Autoplay** picks as old music's did (the same artist, then genre, then era, leaving out what
  is queued and the last 100 plays), reading at most 60 songs of an artist and 12 albums a step
  where old music read 300 and 24, and runs a step only while the call can still pay for it.
- **Purges.** Removing a library's songs deletes what people kept of them, as old music's purge
  did: their playlist entries, shrinking each playlist's counts, their likes, their plays, and
  their queue entries, moving a queue that played one on to the next entry (`music/dependents.ts`,
  in half of each purge call's budget, before the songs go). The listening log keeps its rows,
  which name the song themselves.
- **Artwork.** A result names a song's, album's, or artist's artwork as
  `/music/art/<hash>?ticket=<ticket>`, a shareable `image` ticket for `artworkTicketId(hash)`
  (ADR 0011), which the server's music routes serve (p5-music-server).

## Artist credits (amended 2026-11-24)

Songs and albums credit every artist they name (ADR 0024, "Artist credits").

- **Models.** The `track` and album card validators gain `credits`, each an artist id and the name
  as credited, in order, and the artist card `trackCount`. Both are optional, so an SDK, CLI, or
  app built before them decodes a newer server's answers and a newer one an older server's;
  `artistId` stays the first credit and `artist` the string as tagged.
- **Commands.** `music.artists.tracks` pages the songs crediting an artist. `music.credits.list`,
  `overrides`, `setOverride`, and `removeOverride` let a manager of a music library review and
  correct how its combined credits resolve, with `music:edit` and `manage` on the library, as
  renaming a library needs. They do not set `refusesKeys`: a correction makes nothing that would
  outlive a revoked key, and a manager can undo it.
