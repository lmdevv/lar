# 0020. Ship a branded client per product on a shared base, with one sign-in

- Status: Accepted, 2026-11-03. Amended 2026-11-06 with the account client as built,
  2026-11-07 with one sign-in session per browser (D52), 2026-11-09 with what the iOS keychain
  holds (D48, D59), 2026-11-10 with the movies client on the web as built (D52, D57, D62),
  2026-11-11 with the movies iOS app as built (D12, D48, D51, D56, D59, D62, D64),
  2026-11-14 with the music client on the web as built (D36, D38, D52, D57, D62, D63),
  2026-11-14 with the music iOS app as built (D36, D40, D48, D59, D62, D64), and 2026-12-04 with
  onboarding by QR code on the web (D52) and in the movies and music iOS apps. `legacy/music`,
  whose files it cites, was deleted 2026-11-15; read them at `bd7462a7`.
- Decisions: D12, D36, D38, D39, D40, D48, D51, D52, D56, D57, D59, D62, D63, D64

## Context

Movies has a web app with a Netflix look and an iOS app with the Apple TV app look, both from the
Paper file `[movies]`. Music has its own web app and iOS app. Both use shadcn components restyled
through design tokens. Each product's apps sign in on their own, and each has a "Search ⌘K" field
that opens a command menu.

With one account system (ADR 0003), a user who signs in once expects every product to know them.

## Decision

- **Clients.**
  - `apps/web-account`, the account client at `/` (ADR 0015).
  - `apps/web-movies`, with the Netflix look.
  - `apps/web-music`, with an Apple Music look in light mode and a Spotify look in dark mode.
  - `apps/mobile-movies` and `apps/mobile-music`, both over `@lar-media/mobile-core`.
- **Design.** Each product looks different. They share a shadcn base and a type scale, and each
  has its own accent and styling. The exact split is decided in Paper during the port.
- **One sign-in.**
  - On iOS, a shared keychain access group under one Team ID holds the server connection and the
    account. Each app mints its own session silently and appears as its own device.
  - On the web, the clients share one origin.
- **Search ⌘K** searches only the current client's catalog.

## Consequences

- Signing in to the movies iOS app lets the music iOS app sign in without asking. Each app holds
  its own session and shows as its own device.
- On the web, one origin means one sign-in state for `/`, `/movies`, and `/music`.
- Shared components live once, and product styling stays in each client.
- Searching in the movies app never returns albums.

## Alternatives rejected

- One app for both products. Each product has its own branded client.
- One shared session across iOS apps. Each app mints its own session and shows as its own device.
- A search across every catalog. ⌘K searches the current client only.

## Edge cases settled

- Every iOS app must ship under the same Team ID to share the keychain access group.
- The shared keychain holds the server origin, the user id, and one device grant for the phone
  (D48). Each app exchanges the grant for a session of its own and keeps that session in its own
  keychain. Revoking the grant signs every app on the phone out. Ending one app's session signs
  out only that app, which then asks for the password and does not exchange the grant again (D59).
  ADR 0006, "Device grants as built", records how the core builds it.
- The exact split between shared and per-product UI is open until the port, and Paper decides it
  (`docs/architecture.md`, "Open").

## The account client on the web as built (amended 2026-11-07)

`apps/web-account` is the first web client on the core. It talks to the core only through the
platform SDK. Its session layer is `apps/web-account/src/session/`, and the browser's record is the
SDK's `layerShared`, `keepSession`, and `holdSignIn` in `packages/sdk/src/token-storage.ts`.

### One sign-in session per browser (D52)

A browser holds one session, whoever's, and every client on the origin (`/`, `/movies`, `/music`)
uses it and follows its sign-in, renewal, and sign-out across tabs. Switching person is signing the
current person out, then signing the next one in. A personal browser saves no one else for later.
A shared device, such as a TV, also holds one session: the tile open now. Its picker on `/` opens
one tile at a time, and opening a tile ends the one it replaces. This matches the core, which keeps
one session per device (ADR 0006), so the account client and the core agree on who is signed in.

### What a browser holds

One origin's IndexedDB database `lar` holds the record, in one object store `kv` of string keys.
`localStorage` holds nothing credential-bearing.

| Key                     | Holds                                                                 |
| ----------------------- | --------------------------------------------------------------------- |
| `lar.device`            | the device: its id, its code, and the number of the session kept last |
| `lar.session`           | the browser's one session: its tokens; absent while signed out        |
| `lar.revoked:<session>` | a sign-out, never deleted                                             |
| `lar.signOut:<session>` | a sign-out the core has not confirmed, with its tokens, for any tab   |

How the record changes, each row one transaction:

| Holds                         | Event                                                           | Then holds             | Also                                  |
| ----------------------------- | --------------------------------------------------------------- | ---------------------- | ------------------------------------- |
| nothing                       | a sign-in is kept                                               | its device and session |                                       |
| session S, number n, device D | a sign-in on D with a number above n, or on a new device from D | the new session        | S is revoked and its sign-out pending |
| session S                     | a sign-in that loses                                            | S                      | the loser is revoked and pending      |
| session S                     | a renewal over S's exact tokens                                 | S, renewed             |                                       |
| session S                     | a sign-out                                                      | D and n, no session    | S is revoked and pending              |
| D and n, no session           | a sign-in on D with a number above n, or on a new device from D | the new session        |                                       |

Any tab ends a pending session on the core, then deletes its pending record. The revocation
stays.

The device and the session are two keys so that a full store can still delete the tokens alone,
and the browser keeps its device code. They are always changed in one transaction.

### Signing in

The core decides which session lives, and the browser follows its order. Every session the core
binds to a device takes the next number on the device's count: enrolling a personal device
answers it as `joinSequence`, and a tile's comes from `core.auth.sessions.current`.

- A sign-in starts on a client of its own whose store is memory (`holdSignIn`). It signs in, then
  enrolls the browser's device with the code the browser keeps, or opens the tile with it. The
  session reaches the browser's record only afterwards, with its device and number
  (`keepSession`), because its number exists only once the core has bound it.
- `keepSession` keeps the new session only when the core bound it after the session kept now: on
  the same device with a higher number, or on a new device enrolled from the one the browser kept,
  when the core no longer knew that one. A session the browser signed out is never kept again,
  and keeping the session held now changes nothing.
- The session it replaces, and a session that loses, are signed out in the same transaction: a
  revocation and a pending sign-out. Any tab then ends them on the core, so a loser that is still
  live there, such as one enrolled on a second new device by a tab that raced the first, does not
  stay live. A sign-in that fails on the way is signed out on the core by its own client.
- Two tabs of a new browser that sign in at once each enroll a device. The first kept wins, the
  other loses as above, and its device is left for an admin to remove.
- **One window is accepted.** Two tabs sign in at once on one device. The core binds S2, then S3,
  and ends S2. If S2's answer reaches the browser first, the record holds S2 until S3's answer
  lands, and calls with S2 fail meanwhile, because the core refuses it. A tab whose token or
  refresh is refused reads the record again before it shows signed out. It takes S3 if the record
  holds it, and otherwise signs S2 out only by compare-and-set, while the record still holds S2.
  S3's number is higher, so it is kept either way. **The guarantee:** once both answers land, the
  record holds S3 and every tab uses it. No tab is left signed out, and the core never serves S2.

### A sign-out holds across tabs

The core is the authority: a sign-out ends the session on the server, and the server then refuses
its refresh token and its calls. The browser has to make every tab stop using it, and never bring
it back. IndexedDB's readwrite transactions on one object store run one at a time across every
tab of the origin and work outside secure contexts, so every change reads what it decides on and
writes in the same transaction.

- **Renewal** writes new tokens only while the stored tokens are still the ones the refresh started
  from and the session has no revocation.
- **Sign-out** writes the revocation and the pending sign-out and deletes the session, in one
  transaction. If that fails, as when storage is full, a second transaction deletes the session
  alone, which frees space; the client stays signed out and retries the records. Signing out
  returns once the records are stored, and the client asks the core to end the session in the
  background, backing off from a second to every 30 seconds, until the core confirms. Any client
  that starts, or hears of a write, takes over every pending sign-out. Confirming deletes the
  pending record.
- **Every token passes a transactional check.** Before a client hands out any token, the
  in-memory one included, it reads the session's state in a transaction. The token goes out only
  while the record holds that session and no revocation exists. A read that fails gives no
  token, so nothing leaves unchecked, but it proves nothing about the session: the client keeps
  it, ends nothing, and hands its token out again once the store reads.
- **Only three things ask the core to end a session:** an explicit sign-out, a revocation and
  pending sign-out read from the store, and a session losing a keep (or being replaced by one). A
  store that cannot be read never does.
- **Only the core's revoke confirms.** `core.auth.sessions.revoke` takes any refresh token the
  session ever had, deletes the session and all its refresh tokens, and answers `confirmed`
  whether or not it had already ended. Convex Auth keeps a rotated token's row until the session
  ends, so an old token still proves the session. A refresh that comes back empty proves nothing.
  So a refused refresh reads the record first: it takes another tab's renewal of the session, or
  another session the record holds, and otherwise signs the session out by compare-and-set while
  the record still holds it, which also ends it on the core. The command needs no session,
  because the refresh token is the proof.
- **The `BroadcastChannel` only tells other tabs to read again.** Its message carries nothing, so
  it never carries authority, and a tab never spends a refresh token another tab already rotated.
- **No client clock decides anything.** No record expires, and no answer is refused for its age.
  The core's numbers order sessions, and revocations are never deleted, so a session signed out
  here can never be kept again.
- **Without IndexedDB**, as in some private modes, or when it has not opened within five seconds,
  the browser keeps no sign-in and shows signed out, and a sign-in says to reload the page. It
  never falls back to `localStorage`. The CLI's and old movies' stores are unchanged: a store one
  client owns keeps the session under one key, and the browser's store refuses a bare `save`.
- **What this guarantees.** Once the core confirms a sign-out, no credential of that session works
  anywhere. Before that, every tab stops using it at its next token. The window left is a request
  already sent with a token checked before the sign-out committed.
- None of this needs a secure context. IndexedDB and `BroadcastChannel` work over plain HTTP on a
  LAN or tailnet address, which installs support. Copying uses `copyText` from
  `@lar-media/ui/lib/secure-context`, which `apps/web` shares. The Playwright suite runs a second time
  against the host's non-loopback address over plain HTTP.

### The screen

The screen is one pure function of the server's answer, the session, the picker, and the route
(`session/screen.ts`). Each route declares what it needs: nothing, a sign-in, an account session,
or an admin. Signed out, a shared device shows its picker and any other browser shows sign-in.
Signed in, `/` goes home on a personal device and shows a shared device's picker. A tile session
never has the `account` scope, so account pages tell it to use the person's own device.

### Clients on one origin

D40 asks each client to mint its own session and show as its own device. On the web that would
break the core's one session per device, and the core has no command that mints a session from
another. So clients on one origin share the browser's one session, each running its own SDK client
over the same record, and `/movies` and `/music` never sign in themselves. The core now has D48's
grant exchange for iOS (ADR 0006). The web keeps one session per browser (D52) and does not use it.

### Links carry their secret in the fragment

An invite is `/invite#mi_<id>.<secret>`, and a reset link is `/reset#mr_<id>.<secret>`.

- The browser never sends a fragment, so the secret appears in no request line, proxy log, or
  `Referer`.
- Before the router starts, `session/link-secret.ts` moves the secret into memory and replaces the
  history entry with the bare page. The address bar and history never hold it after the first
  load. Signing in from either page replaces the entry again with `/`. A reload drops the secret,
  and the page asks for the link again.
- Every page sets `Referrer-Policy: no-referrer`, through a meta tag in `index.html` and a header
  from the Vite dev and preview servers. The production server sends the header once it serves
  this client (phase 4).
- `/device?code=` keeps its code in the query. The user code is not a credential. Only the
  device code, which never leaves the waiting client, redeems the sign-in, and approving needs a
  signed-in account. RFC 8628 puts the same code in its `verification_uri_complete`.
- Old path links, `/invite/<code>` and `/reset/<code>`, are refused. Installs start fresh (D03).
- The account client's Playwright project keeps no trace, screenshot, video, or page snapshot of a
  failure, only text, because its pages and requests carry passwords, tokens, and link codes. After
  every run, a check reads `test-results`, which is what CI uploads, traces included. It fails the
  run and deletes any file that holds a core secret, a JWT, a Convex Auth refresh token, or one of
  the passwords the tests make.
- On an iPhone or iPad, the invite page also links to the invite in the Movies and Music apps:
  `movies://invite?server=<server>&code=<code>` and `music://invite/<code>?server=<server>`, the
  shapes the apps' link parsers read. Opening one hands the code to the app, so it reaches no
  request line either.

### Onboarding by QR code (amended 2026-12-04)

A phone joins by scanning a QR code off a screen that already holds a sign-in. Every QR code is a
link the account client already has, drawn with `@lar-media/ui`'s `QrCode` as black on white in
both themes, since some phone cameras read no light-on-dark code.

- **Links shown once.** An invite, a reset link, and a sign-in invite (ADR 0003) each show their QR
  code beside the copy field. An admin makes a person's sign-in invite from Admin, Users, for the
  same people they may send a reset link. Anyone makes one for themselves from You, Devices with
  `Add a device`; a session that holds fewer scopes than its person is refused, and the page asks
  for a password sign-in.
- **The server's address.** Admin, Server shows the address the household connects to as a QR
  code, so a phone that scans it opens the server and the apps connect to it.
- **Switching person.** A browser holds one session (D52), so accepting an invite signs out whoever
  is signed in. The invite page says so before anything happens: `Sign in as bo? This signs Alice
  out of this browser.` It waits to show until it knows who is signed in. A person who opens their
  own sign-in invite signs in again without the question.
- **Signing in with a phone.** For a laptop or a TV, the sign-in page starts a device sign-in, shows
  its code and `<origin>/device?code=<code>` as a QR code, and keeps the session once a signed-in
  phone approves the code, on `/device` or in the movies app's scanner. The session is kept as any
  other sign-in: the browser enrolls its device, then `keepSession`. Leaving the page or asking for a
  new code stops the wait, and a denied or expired code offers a new one.

### Rejected

- Several people's sessions in one browser, with a picker of saved people (rounds 1 to 9 of
  #121). It needed a person-to-slot mapping, staging slots, promotions ordered per person and per
  device, and device epochs, and every round of review found another cross-tab race in that
  machinery. D52 settles that a browser holds one session.
- One shared session key with the other people's tokens stashed elsewhere and swapped in. The
  stash goes stale at the first refresh, and Convex Auth then ends the session as reused.
- `storage` events as the notification. They fire only for `localStorage` writes, and the store
  makes none; a `BroadcastChannel` tells the other tabs instead.
- Web Locks around each write. They exist only in secure contexts, and a lock does not make
  another process's copy of `localStorage` current.
- Any session state in `localStorage`. Four rounds of review each found a new interleaving, because
  nothing there checks and writes as one step. IndexedDB transactions do.
- Keeping a new session as soon as it signs in. Its number on the device exists only once the core
  binds it, so the browser could not tell an older sign-in from a newer one.
- Secrets in the path or the query. Both reach the server's request log and any proxy in the
  first request, and stay in history until the link expires.

## The movies client on the web as built (amended 2026-11-10)

`p4-movies-cutover` moved `apps/web` to `apps/web-movies`, the package `@lar-media/web-movies`, built
for and served at `/movies/`. It talks to the core only through the platform SDK, and to the
media server's own routes with the session's token (ADR 0010).

### No sign-in of its own (D52)

- `/movies` opens the origin's shared IndexedDB store, which now lives in
  `packages/ui/src/lib/browser-session.ts` and serves the account client too. `MoviesSession` in
  `apps/web-movies/src/session/session.tsx` runs the platform client over it.
- It follows sign-in, renewal, switching, and sign-out across tabs through that store, as the
  account client does.
- A browser with no session, or whose session ends in any tab, goes to `/`. There the account
  client shows sign-in, or a shared device's picker.
- Switching person is signing out, then signing in at `/` (D52). The movies client has no sign-in
  page and no picker.
- The sign-in, welcome, setup, invite, device, and profile pages, and the admin pages for users,
  devices, and API keys, are deleted from the movies client. The account client has their
  replacements.
- In development, the movies Vite server serves `/movies/` and proxies every other path,
  WebSockets included, to the account client's dev server at `ACCOUNT_DEV_URL`. Development is
  then one origin too, and both clients share one store.

### Shared and movies-only UI

The plan asked for this split to be read from the `[movies]` Paper file. Paper Desktop was not
running during the cutover, so **the split was not read from Paper**. It moves only code that both
clients duplicated, and it changes no screen's look. Whether Paper agrees stays open
(`docs/architecture.md`, "Open").

These modules moved into `packages/ui`:

| Module                   | Holds                                                                      |
| ------------------------ | -------------------------------------------------------------------------- |
| `lib/failure`            | `describeFailure`, `isFailure`, and `toastFailure` for an expected failure |
| `lib/browser-session`    | the browser's one session store                                            |
| `lib/pages`              | paging through a paginated core query                                      |
| `components/page-header` | a settings screen's heading: breadcrumb, title, facts, and actions         |

Each client keeps its own shell, routes, screens, and styling. The movies client keeps Home, Movies,
Shows, titles, people, collections, genres, search, My List, the player, its Preferences, and its
admin pages. The account client keeps sign-in, the picker, invites, device approval, reset links,
account settings, and its admin.

### Settings and admin (D57)

- The movies client's settings are only Preferences, the theme this browser keeps, and a link to
  the account client's settings. Preferences that follow the person, such as subtitles and audio
  language, are set there.
- The movies client keeps the admin pages for movies content: Libraries, a library's page, a
  title's match page, and the Jellyfin and Plex importer. They need `movies:edit`, and the
  importer needs an owner or an admin.
- The server status and backups pages moved to the account client's admin, since they are the
  server's and not movies'.

### Left for p4-movies-parity (D62)

The core lacks some data that old movies' admin pages showed. The cutover ports the pages without
them, and the parity unit `p4-movies-parity` brings them back before the release:

- a library's file list and its filters, and a file's summary;
- the match status on a library's title rows;
- the jobs list, and canceling a scan or an import from it;
- a scan's start time and message;
- a backup job's state on the backups page.

The library page's "Scan now" asks for a full scan, which reads every file again, as old movies'
did: `core.libraries.scan` takes `mode: "full"`, carried in the scan job's payload to the server's
scanner. A full request joins a scan already queued or running, whatever its mode, as before.

## The movies iOS app as built (amended 2026-11-11)

`p4-mobile-movies` moved `apps/mobile` to `apps/mobile-movies`, the package `@lar-media/mobile-movies`,
on the platform SDK. What every [media] iOS app shares lives in `packages/mobile-core`: the server
connection, the keychains, sign-in, and device enrollment.

### Connecting

People type the server's address. `@lar-media/mobile-core/server` checks `/api/health`, then reads
`convexUrl` and `moviesUrl` from `/api/client-config` (ADR 0027): the core to run the platform
client on, and the movies web client, which a shared title link opens as `<moviesUrl>/title/<id>`.
Every sign-in goes to the media server's sign-in boundary, `signInUrlFor` the server's address
(ADR 0007).

### What the keychains hold (D48)

| Keychain group                         | Key                    | Holds                                                             |
| -------------------------------------- | ---------------------- | ----------------------------------------------------------------- |
| shared, `<Team ID>.dev.lmdevv.lar`     | `lar.phone`            | the server's address, the person's user id, and the grant         |
| the app's own, `<Team ID>.<bundle id>` | `lar.server`           | the connection: the server, the core, and `moviesUrl`             |
| the app's own                          | `lar.session.<server>` | the platform client's session tokens                              |
| the app's own                          | `lar.app.<server>`     | the app's device code, who it last signed in as, and its D59 mark |
| the app's own                          | `movies.*`             | the app's local preferences                                       |

- Every app lists its own group first and the shared group second in its
  `keychain-access-groups` entitlement, and `app.json` names the Team ID (`ios.appleTeamId`), from
  which the app forms both names at run time (`groupsFor` in `@lar-media/mobile-core/keychains`).
- Every keychain read, write, and delete names its group. iOS puts an item written without one in
  the first group the entitlement lists, so an unnamed write could land in the shared group, where
  the phone's other apps would read a session. Listing the own group first is a second guard.
- The records sign-in's safety depends on, the D59 mark, the person, and the grant, are written
  durably: a write the keychain refuses, as while the device is locked, throws and holds nothing,
  so the sign-in stops and the password prompt stays. Only records whose loss is harmless, the
  connection and the app's local preferences, fall back to memory for the launch.
- A build that cannot write the group, such as one without a team, keeps the shared record in the
  app's own keychain. It then works alone: nothing reaches the phone's other apps.
- An app with no connection of its own, whose shared keychain names a server, connects there on
  its first launch without asking.

### Signing in

- **The D59 mark.** Before any call that can open a session, the app sets `opened` in its own
  record. A launch that finds it set, or a person recorded, asks for the password and never
  exchanges the grant. So every state a crash can leave from the first write on, mid sign-in or
  mid exchange, asks for the password (`@lar-media/mobile-core/sign-in.test.ts`, "a crash part way
  through a sign-in", starts a launch from the state after each write).
- **A password, an owner setup, or an invite** opens a session. The app enrolls its own device
  with the device code it keeps and records who signed in, then issues the phone's grant with
  `core.devices.deviceGrants.issue`, handing over the grant the shared keychain holds for this
  server. A grant of the same person is confirmed. Another person's is revoked, with every session
  it minted (D64). The grant is the last thing written, to the shared keychain, once every call
  has succeeded.
- **A device code** that someone approves opens a session that may not issue a grant (ADR 0006),
  so the app only enrolls. The shared keychain keeps whatever grant it held, and the phone's next
  password sign-in confirms or revokes it.
- **First launch.** An app that opens signed out and has never begun a sign-in on this server sets
  its mark, exchanges the shared grant for a session of its own (`Credentials.Grant`), then enrolls
  as its own device.
- **D59.** Once the app has begun a sign-in on a server, it never exchanges the grant again. When
  its session ends, whether the core refused it or the person signed out, the app shows sign-in
  with the person's username filled in and asks for the password. The platform client first
  refreshes once on `Unauthenticated` (D51).
- If issuing or enrolling fails, the app signs the new session out again, so it is never left
  signed in without its grant or its device.
- The platform client reports signed in as soon as the session opens. The app keeps its sign-in
  screens until the grant and the device are done, so no screen runs on a session that has no
  device yet.
- **Signing out** ends only this app's session. The grant stays in the shared keychain for the
  phone's other apps, and the next person's password sign-in replaces it (D64). Switching person
  is signing out, then signing in (D12, D52). A kid signs in as their own user, and the core
  applies their restrictions.

### QR codes (amended 2026-12-04)

A phone joins, signs in, or connects by scanning a QR code another screen shows. Every code is a
link the app already opens: an invite (`<server>/invite#<code>`, join or sign-in, ADR 0003), a
device's approval link (`<server>/device?code=<code>`), or a server's address.

- **One scanner.** Scan QR Code opens from Welcome, Sign In, and Approve a Device.
  `@lar-media/mobile-core/scanned-code` reads a code as an invite (by the app's own parser), then
  an Apple TV setup link (`movies://set-up-tv` or `music://set-up-tv`), then a device's code, then
  an `http` or `https` address. An invite opens the way its deep link does. A TV setup link opens
  `/set-up-tv` for a session holding `account` to connect and sign in an Apple TV on the same
  network (also directly from the iOS Camera app). A device's code opens its approval for a
  session holding `account`, on the server the link names. An address connects. Anything else gets
  a line saying why.
- **Another server.** An invite or address for a server other than the connected one asks to
  switch, finds the server first, so one that doesn't answer leaves the app where it was, then
  connects there, forgetting this app's session on the old server as Change Server does.
- **Switching person.** An invite opened while someone is signed in is looked up, and the person
  is asked: "Sign In as alice?" for a sign-in invite, "Join as Someone New?" for a join invite.
  Agreeing signs them out, with their downloads, and a sign-in invite then signs in at once. A
  sign-in invite for the person signed in says so. Switching still signs out before it signs in,
  and the new person's sign-in replaces the phone's grant (D64).
- **Codes it shows.** A new invite shows its QR code beside Share. An admin's page for another
  admin or member offers a Sign-In QR Code from `core.accounts.invites.createSignIn`, which the
  core allows as it allows a reset link, so never for the admin themselves or the owner. You >
  Add a Device makes one for yourself; the core refuses it to a session holding fewer scopes than
  the role allows, and the app then says to sign in with the password. The owner's Server page
  shows the server's address, and Sign In with a Code shows its approval link. Each code is
  `@lar-media/mobile-core/qr-code`, drawn black on white so a camera reads it in either theme.

### What moved where

- Browse, titles, my list, history, and search read `platform.movies.*`.
- The player takes one ticket per start from `movies.play.start` and reports with its
  `playbackId` (ADR 0011). It renews no token. It stops its server stream at once, with
  `Playback.stopNow`, when it is torn down, and when nobody watches or hears it while the app is
  away: in the background with no Picture in Picture and nothing playing (owner, 2026-11-11). A
  stream someone watches in Picture in Picture or hears as background audio keeps its transcode
  slot; it stops when Picture in Picture closes or playback pauses there. A start that answers
  while the app is in the background opens no stream until the app comes back. iOS sends the
  background event before it ends an app, so a paused player is stopped before a kill. The rules
  are `StreamLifecycle` in `apps/mobile-movies/src/lib/player/app-state.ts`.
- Downloads follow `core.downloads.list` and fetch through 15-minute download tickets (ADR 0019),
  and offline progress goes to `movies.play.reportOffline`.
- The core keeps audio and subtitle languages, autoplay, automatic skipping, and streaming and
  download quality, so the web clients show what the app set. The rest stay on the phone.
- Profiles, profile PINs, watch rooms, and together are deleted (D12, D62). Shared-device tiles,
  unlock codes, and approvals stay in the web account client.
- The owner screens for libraries, users, import, and backups moved onto the core in
  `p4-mobile-owner` (D56); see "The owner screens on the core" below.
- API Keys creates a key and shows its secret once to copy, revokes by ID the keys made on this
  phone since the app opened, and ends every key. The core has no query that lists a person's
  keys, so the screen lists only those it made; listing every key waits for a core query, a
  logged parity follow-up.
- Left out because the core has no data for them (D62): a person's own list of signed-in devices
  (the Devices screen lists the registry, for admins), and the email on the account screen
  (accounts have only a username).

### The owner screens on the core (amended 2026-11-11)

`p4-mobile-owner` moved the iOS owner screens onto the platform SDK, and the app no longer holds
the old movies SDK or a Convex client of its own. They open for an owner or an admin holding the
`admin` scope, as the server's library, user, import, and backup commands need.

- **Libraries** list the movies libraries the person manages (`core.libraries.list` at `manage`).
  A library is made with `core.libraries.create` as kind `movies`: the core keeps movies and
  shows in one kind and tells them apart by their files, so the form lost old movies' Movies and
  Shows choice. Renaming is `core.libraries.rename`; new folders are `core.libraries.setFolders`,
  which rescans. The library and scan screens read `core.libraries.get`, which keeps only the
  latest scan, so the list of recent scans became the latest scan's row. A cancel names the
  attempt the screen showed and says so when the scan had started over (`movedOn`). Counts the
  core hides from a restricted editor (`items`, the file summary) are left out, not shown as zero.
- **Files and matching** page `movies.files.list` with `usePages`, which loads a page the
  core asks to split as two. Fix Match searches TMDB through the media server
  (`metadata.searchCandidates`) and matches with `movies.metadata.match`.
- **Import** connects, previews, and starts through the media server (`imports.connect`,
  `imports.preview`, `imports.start`) and follows the run with `movies.imports.get`. The old app
  had no cancel, so this one has none either (D62).
- **Backups** page `core.server.backups.list`, show a backup in progress from
  `core.server.backups.active`, run one with `core.server.backups.run`, and restore through the
  media server.
- **Users and invites** are shared: their state lives in `@lar-media/mobile-core/accounts` (roles, who
  may change whose role, library access from grants, the invite link) and
  `@lar-media/mobile-core/use-accounts` (the household, pending invites, making and revoking an
  invite, saving a person), and each app draws them in its own look. The music app reuses them in
  `p5-mobile-music`. An invite is made by `core.accounts.invites.create`, which makes the code on
  the server and answers it once; the app shares `<server>/invite#<code>` and never sends a code
  back in a mutation. Library access follows grants for every role, since a core library is
  private until shared, admins included (ADR 0024). The page shows a person's own grant, which
  it gives at `view` and takes away (`core.permissions.grants.set` and `remove`), apart from what
  reaches them through the household or a group they are in, as the core's `levelOn` counts it:
  taking their own grant away reads `View, through Family`, never Not Allowed, while a group
  still reaches them. The maker's grant to manage shows as Manages and stays. The page keeps the
  grant's real level, view or edit, so it asks before taking away a grant another admin raised
  meanwhile. It reads the person's own groups with `core.permissions.groups.memberOf`, an admin
  query over their memberships, at most 16 (`GROUPS_PER_USER_MAX`), never every group's members.
- **Owner forms save only what the person edited** (`@lar-media/mobile-core/edits`). A row on screen
  keeps following the core while someone edits it, so a form never compares its fields with the
  live row: each field keeps the value it had when the person began editing it, a save writes
  only fields changed from that value, and it asks before writing over a field another admin
  changed meanwhile. The library edit form, a person's page, and Fix Match work this way, so a
  rename never writes back folders moved meanwhile, and saving library access never sends back
  a role another admin changed.
- **Shared with every iOS app** besides the users and invites screens: paging over the core's lists
  (`@lar-media/mobile-core/pages`), the failure lines (`@lar-media/mobile-core/failure`), and saving
  edits (`@lar-media/mobile-core/edits`).
- Left out because the core has no command for them (D62): disabling and enabling an account, and
  an email on an invite.

## The music client on the web as built (amended 2026-11-14)

`p5-web-music` ported old music's web app (`legacy/music/apps/web`) to `apps/web-music`, the
package `@lar-media/web-music`, built for and served at `/music/`. Its player moved to
`packages/player` (`@lar-media/player`). It talks to the core only through the platform SDK's
`music.*` and `core.*` commands, and to the media server's music routes with tickets (ADR 0010,
ADR 0011).

### No sign-in of its own (D52)

- `/music` runs the platform client over the origin's shared store, as `/movies` does
  (`apps/web-music/src/session/session.tsx`). A browser without a session goes to `/`.
- Old music's sign-in, setup, invite, and reset pages are gone; the account client has their
  replacements. Its account settings page stays in `/music` with the name you go by and Sign out,
  which signs every client on the origin out.
- In development the music Vite server serves `/music/` and proxies every other path to the
  account client's dev server, as the movies one does. `scripts/dev-stack.sh` writes its
  `.env.local` and gives it base + 8.

### Looks

Paper Desktop was not running, so **no `[music]` artboard was read from Paper**. The client keeps
old music's screens and its tokens, which old music took from the `[music]` Paper file: light
follows Apple Music with a red accent, dark follows Spotify with a green accent and rounded panels
on black. The tokens moved to `packages/ui/src/styles/music.css` under their Paper names; the music
client imports it instead of `globals.css`, whose `[movies]` tokens share some names with other
values. Old music's restyled shadcn components stay in `apps/web-music/src/components/ui`, since
`packages/ui`'s are drawn in the `[movies]` tokens. Checking every screen against the `[music]`
artboards stays open (`docs/architecture.md`, "Open").

### The player

- `packages/player` keeps old music's engines unchanged: the MSE engine that appends fragmented MP4
  for sample-accurate gapless playback, and the HTML audio fallback, with old music's stream
  profiles and its recovery from a stalled, refused, or failed stream.
- The core keeps the queue and the entry playing (`music.queue.*`). Whether the browser plays, and
  where in the song, is the browser's, as old music's player held it for the device that played.
  The playback controller picks next and previous with old music's rules (`queue-order.ts`) and
  sends `music.queue.jump`; when the engine moves to a preloaded song without a gap, the core
  follows. A move made elsewhere, such as the CLI's `music queue jump`, loads here when this
  browser plays.
- Each load starts the song with `music.play.start` and streams it with that start's ticket. The
  controller renews the ticket before it expires, worked out from the ticket's own lifetime so a
  skewed device clock still renews in time, and once more after the server refuses it (`401`), as
  old music renewed its signed URLs (ADR 0010). A start is reported once with `music.play.report`,
  once the listener heard half the song or 30 seconds of it, whichever is shorter
  (`play-count.ts`). Heard time is how far the engine's reports say the song moved on, never
  further than the player's own clock allows, so a pause, a stall, or a seek adds nothing, and a
  song skipped sooner is no play. A fresh ticket or a move to a Cast receiver goes on with the same
  start; repeat one and a gapless move to the next song start a new one.
- Every start that played also goes to the person's listening log once it ends, early skips
  included, with `music.play.end`: when it began and ended, the song time heard as counted for a
  play, and how it ended. `finished` played to the song's end, `skipped` gave way to another song,
  and `stopped` ended with nothing after it: playback moved to another device, the person joined
  a session or left one, or the player closed. A song autoplay added and a session's song say so.
  History, its plays, and what reads them are unchanged. The server records a start once by the
  playback it first played from, or a downloaded copy's by its song and start on the device's
  clock, however often it is sent. It keeps the heard time as the player counted it, in whole
  milliseconds up to a day: the start's times are on the device's clock, which can be set at any
  moment, so they cannot check it. It moves each time onto its own clock by `clockOffsetMs`, which
  the player measures just before each send (`measureClockOffset` in the SDK): it reads
  `core.server.time`, takes the reading as made halfway through the round trip, and reads again
  when a trip took longer than 4 seconds, so the offset is off by 2 seconds at most. The offset
  travels in the call, so a call a Convex client holds through an outage and delivers on
  reconnect, with the arguments it was made with, still saves the times its starts played; a send
  time in the call would count that wait as clock skew. The phone's offline plays
  (`music.play.reportOffline`) send the offset the same way. The browser keeps the
  starts it has not sent, and the playing one every 5 seconds, in local storage: a slot per tab
  and person. The next tab of that person takes a closed tab's slot and sends it, so closing a tab
  mid-song loses at most 5 seconds of it. A tab tells live slots by the Web Lock each tab holds on
  its own, or, over plain http where browsers give no Web Locks, by asking the other tabs on a
  `BroadcastChannel`: a slot no tab answers for within a second is a closed tab's. A frozen tab
  can't answer, so its slot goes as last kept, and the start records once with what was heard
  then. A guest's page keeps them only while it is open.
- Quality, volume, and gapless come from the synced settings (D36): `streamQuality` and `volume`
  for this device, `gapless` for the person. Old music's three qualities map onto the core's tiers
  (`lossless` from `auto` and `original`, `high` from `high` and `standard`, `data-saver` from
  `low`). Gapless off plays through HTML audio. A browser the core keeps no device settings for
  keeps them in local storage, as old music did.
- The browser keeps where it left the playing song, so a reload resumes there paused, as old
  music's server kept the position.
- Adds that the core takes a call at a time (`rest`) continue after the last entry added
  (`afterItemId`), and a failed add is never sent again: the queue on screen shows what landed.
- `music.queue.play` starts a new generation of entries, after which Convex refuses the cursors a
  live queue list was following (`InvalidCursor`, reported by the SDK as a protocol error). The
  player's queue pages then start over, as Convex's own paginated hook does.

### Settings, admin, and the command menu (D57)

- Music's settings are Account and Playback. API keys, People, Libraries, and Jobs link to the
  account client, which keeps them for every product. Old music's Jobs page moved to the account
  client's admin at `/admin/jobs`, over `core.jobs.list` (ADR 0012): the server's jobs of every
  kind, newest first, with their progress, attempts, and errors, Cancel and Retry on a library's
  scan, and the failed ones counted.
- ⌘K searches songs, albums, artists, your playlists, and radio stations in one list (D38).
  Guests see no stations. Restricted listeners see only saved stations they can access.
  Listeners who can add stations also get results from the radio directory.
- The menu opens screens and runs player actions. On desktop, the action bar shows what you
  can do with the selected result. Press ⌘/ on macOS or Ctrl+/ elsewhere to see its shortcuts.
  The menu leaves out forms for registry commands because the SDK does not expose their schemas.

- The share dialog picks people from `core.accounts.directory.list` (ADR 0005), for members and
  admins alike, as old music's picked from `people.directory`.
- A list whose later page fails keeps the rows it has and shows the failure with Try again under
  them, which loads that page again. A failed first page goes to the screen's error, as before.

### Left out (D62, D63)

- Jams wait for `p6-together-music`, and Play on and remote control for `p6-connect-web`.
- Old music's "Reconnecting" banner read its Convex client's socket state, which the platform SDK
  does not expose; the media server's banner stays.
- Crossfade: old music had none, so the player does not cross songs over, whatever the synced
  `crossfade` setting says (D62).

## The music iOS app as built (amended 2026-11-14)

`p5-mobile-music` ported old music's iOS app (`legacy/music/apps/mobile`) to `apps/mobile-music`,
the package `@lar-media/mobile-music`, over `@lar-media/mobile-core` and the platform SDK. Its bundle
identifier is `dev.lmdevv.lar.music` (ADR 0001), and it names the Team ID and lists the two
keychain groups the movies app lists: its own, `<Team ID>.dev.lmdevv.lar.music`, then the shared
`<Team ID>.dev.lmdevv.lar`.

### Signing in (D40, D48, D59, D64)

- Connecting, the keychains, the D59 mark, the grant exchange, and enrolling are mobile-core's,
  exactly as "The movies iOS app as built" describes. An app that remembers no server and whose
  shared keychain names one connects there on its first launch, exchanges the phone's grant for a
  session of its own, and enrolls as its own device under the phone's name. So after the movies
  app signs in, the music app opens signed in as the same person, and each app is one device and
  one session in the person's devices.
- Ending the music app's session leaves the movies app signed in: the music app then shows sign
  in with the person's username filled in and never exchanges the grant again. Revoking the grant
  ends every session it minted, so both apps show signed out at their next call.
- Old music's forms asked for an email; the core has usernames. Sign in, creating the owner, and
  accepting an invite take a username, and the name field becomes the display name
  (`core.accounts.me.setDisplayName`). A reset link signs in through mobile-core's new
  `resetPassword`, which sets the D59 mark and issues the grant like the other password sign-ins.
- Invite and reset links are the account client's (`<server>/invite#<code>`,
  `<server>/reset#<code>`) or the app's own `music://invite/<code>?server=<server>`; old path
  links are refused, as on the web.

### QR codes (amended 2026-12-04)

The music app scans and shows the codes the movies app does ("QR codes" under "The movies iOS app
as built"), with the same scanner (`readScannedCode` over this app's `parseEntryLink`), the same
questions, and `@lar-media/mobile-core/qr-code` drawn black on white. It differs here:

- **Where.** Scan QR code opens from Welcome, Sign in, and Settings, Approve a device. Sign in
  offers Sign in with a code, which shows its approval link as a QR code. Settings offers Approve a
  device and Add a device to a session holding `account`. Scanning an Apple TV setup link
  (`movies://set-up-tv` or `music://set-up-tv`) from the scanner or the iOS Camera app opens
  `/set-up-tv` for a session holding `account`.
- **Reset links.** A scanned reset link opens as its deep link does. Opened while someone is
  signed in, it still asks them to sign out first.
- **Another server.** Switching servers for a link or an address keeps this app's session on the
  old server, as this app's Change server does, so connecting back resumes it.
- **Switching person.** Agreeing signs out as Account's Sign out does, which deletes this
  server's downloads on the phone.
- **Codes it shows.** A new invite and a reset link show their QR code above the link. A person's
  page in People offers a Sign-in QR code, and Administration's server row opens the server's
  address as a QR code.

### The player (D36, D62)

- The player is `@lar-media/player`'s `PlaybackController` over old music's native engine: one
  expo-audio player per stream, the next song preloaded in a second one that starts the moment
  the first ends, with lock-screen controls through expo-audio and the `RemoteCommands` module,
  and background audio. Old music's phone did gapless this way, not sample-accurately; the
  engine logs each song change (`[gapless]`, in development) so the gap can be read. No
  crossfade, as old music had none (ADS-296).
- Each load takes a ticket from `music.play.start`; tickets renew before they expire and once
  after a `401`, as on the web (ADR 0010). A downloaded song plays from its file, online too.
- Quality and volume are the core's device settings, gapless the person's. A phone's `auto` plays
  `high` (AAC 320 kbps), as old music's phone started: lossless is a choice in settings.
- While the server cannot be reached, the player plays the phone's own queue of downloaded songs,
  seeded from the core's last queue, as old music's local session did. Its plays, counted as on
  the web and each stamped with when it started, go to history with `music.play.reportOffline`
  once the server answers, and a queue changed here replaces the core's at the next pause. The
  app finds the server gone by asking the media server's health check, since the platform client
  does not say how its connection stands; a new queue that goes unanswered for 4 seconds asks at
  once.
- Starts go to the listening log as on the web. The phone keeps the ones not sent, and the playing
  one every 5 seconds, in its keychain for the person and server, and sends them at the next
  launch and each time the server answers again.

### Downloads (ADR 0019)

The core keeps the songs a device holds, not albums or playlists, so the phone keeps the albums,
playlists, and songs someone downloads as pins in its vault, and reads each one's songs from the
core (`music.albums.tracks`, `music.playlists.items`, `music.tracks.get`). Old music's sync engine
plans what to fetch and delete as before. Each song is kept with `core.downloads.add`, fetched as
the finished file with a 15-minute ticket from `core.downloads.fetch`, and kept at the revision
`core.downloads.list` names. A song no download holds any more is released with
`core.downloads.remove`, also when it was removed offline. Lyrics are kept with each song from
`music.lyrics.get` when it arrives. The core's `standard` download quality keeps AAC 320 kbps
copies and `high` the original where iOS plays it.

### Settings and admin (D57)

Settings keeps Account, Playback, Downloads, and API keys (`core.auth.apiKeys.*`, a new key
holding this session's scopes). Administration keeps People and invites over mobile-core's
accounts (an invite's link shows once, since the core keeps only a hash of its code), Libraries
over `core.libraries.*` with who listens as grants (shared with the household, or only the people
added), Jobs over `core.jobs.list` with a scan's cancel naming the attempt shown, and the server's
LRCLIB switch (`music.lyrics.configure`).

### Left out (D62)

- Jams and remote control wait for phase 6, with the device sheet, the Jam guest pages, and the
  Jam guest switch in server settings.
- Old music's registry actions (forms from its command schemas) stay out, as on the web.
- Suspending and removing an account: the core has neither command.
- An album or playlist download follows its songs while the app runs, where old music's server
  kept each download's songs and the phone asked it.
- The phone's own queue lives in memory only, where old music kept it across launches.

## The Apple TV (tvOS) clients as built

`apps/tv/movies` (`@lar-media/tv-movies`) and `apps/tv/music` (`@lar-media/tv-music`) are minimal
10-foot tvOS clients built with Expo, Expo Router, `react-native-tvos`, and
`@react-native-tvos/config-tv` (`EXPO_TV=1`).

- **Shared headless cores.** Movies reuses `@lar-media/movies-core` (catalog, preferences,
  `PlayerController`, hardware-aware Apple TV HD vs. Apple TV 4K capabilities, and `HdrScreen`).
  Music reuses `@lar-media/music-core` and `@lar-media/player` (`PlaybackController`,
  `NativeEngine`, `expo-audio`, `RemoteCommands`, queue listing, and synced lyrics). Both share
  `@lar-media/mobile-core` (connection, keychain, shared-device picker state machine) and
  `@lar-media/tv-ui` (10-foot focus components, Siri Remote hook, Connect, QR Device Code, and
  ADR 0006 User Picker screens).
- **Same Apple signing and shared server discovery.** Both TV apps use the same Apple Team ID
  (`J9DZZ82K23`), bundle identifiers (`dev.lmdevv.lar.movies`, `dev.lmdevv.lar.music`), and shared
  keychain access group (`$(AppIdentifierPrefix)dev.lmdevv.lar`) as the iOS apps. Connecting one
  TV app records the server URL in the shared keychain so the sibling TV app discovers it on launch.
- **Setting up from an iPhone.** Before the TV has a server, the Connect screen listens on a local
  ephemeral port with TLS 1.2 PSK (`LocalLinkModule`) and shows a one-time QR code
  (`movies://set-up-tv` or `music://set-up-tv`) with its private IPv4 addresses, port, and 32-byte
  key, rotating every five minutes. A signed-in iPhone (Lar Movies or Lar Music, via the iOS Camera
  app or Lar's scanner) connects, asks once to confirm, sends its `ServerConnection`, waits for the
  TV to verify the server and request a device code, and approves it with the person's scopes so
  the TV signs in with no typing. A shared TV that already belongs
  to the server opens its picker instead, and says so to the iPhone. Typing a server address stays on
  the left side of Connect, and if the local link drops after connecting, or the approval takes over
  30 seconds, the ordinary device-code sign-in screen takes over.
- **QR onboarding and shared-device picker.** TV apps sign in with a QR / 8-character device code
  approved on a phone or browser (never issuing a cross-app device grant, per ADR 0006). When
  enrolled as a shared device, both apps resume an active saved session on launch and show the
  household tile picker when signed out or switching profiles, supporting 4-to-7 digit unlock
  codes, adult phone approvals, and password fallback.
- **Player options in the system player.** Movies plays in tvOS's own player. A film starts in
  the languages saved in the person's account, and the bar adds Subtitles, Audio track, Quality,
  Speed, Sleep timer, and Next episode controls through a tvOS part of the `expo-video` patch.
  The app draws text subtitles itself, in the person's saved style, and keeps AVPlayer from
  showing the text tracks inside a file.
- **Out of scope on tvOS v1.** Offline downloads, camera QR scanning, owner/admin setup screens,
  and direct mobile-only native plugins (`expo-camera`, `expo-brightness`, `expo-haptics`,
  `expo-screen-orientation`, `expo-battery`, `expo-clipboard`, `@expo/ui`) stay out of `apps/tv/*`.
