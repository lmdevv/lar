# 0011. Use one signed ticket format for every route that serves bytes

- Status: Accepted, 2026-11-03. Amended 2026-11-04 with the format as built and with how long
  playback and Cast keep their ticket, and 2026-11-10 with the server's admission of tickets, and
  again the same day with the movies client's side. `legacy/music`, whose files it cites, was
  deleted 2026-11-15; read them at `bd7462a7`. Amended 2026-11-15 with receiver credentials, which
  a Cast receiver's URLs carry in place of the ticket.
- Decisions: D26, D46

## Context

Both products sign media URLs in Convex and verify them on the media service, in different
formats.

- Movies' playback tokens are `v1.<payload>.<signature>`, an HMAC-SHA256 over a JSON payload that
  names the audience, user, profile, file, playback session, purpose, and expiry. They last six
  hours. The media service refuses a token whose playback session has ended, even before it
  expires, by watching the session in Convex (`docs/decisions.md`, "Playback tokens").
- Music signs a stream or an artwork hash with an expiry, using HMAC-SHA256
  (`legacy/music/packages/commands/src/signed-url.ts`). Artwork URLs name no user, so images
  cache.

Media elements such as `<video>`, `<audio>`, and HLS segment fetches cannot set headers, so the
signature has to travel in the URL.

## Decision

- Every byte-serving route takes one ticket format. A ticket is an HMAC over its audience,
  principal, resource, purpose, and expiry, with a key id for rotation. It travels as a query
  parameter.
- **Personal tickets** name the user and the session. They last up to 6 hours. The server watches
  the session's status and refuses a ticket as soon as its session is revoked.
- **Shareable tickets** name no one. Their expiry rounds to fixed buckets, so the same image gets
  the same URL for a while and caches.
- **HLS segments** inherit the playlist's ticket.
- A personal ticket's 6 hours limit when a stream may start. Once a stream starts, its later
  requests are authorized by the stream itself while its session stays live (D46).

## Consequences

- Streams, downloads, artwork, subtitles, and trickplay images share one verifier on the server
  and one signer in Convex.
- Signing out ends playback within the server's watch on the session, not at ticket expiry.
- Keys rotate by key id, without a change to the format.
- Playback that outlives a personal ticket needs no new ticket, and neither does a Cast receiver
  that keeps the URL it was given. Only a new start does. "Long playback and Cast" below has the
  details.
- The purpose is signed, so each route can refuse a ticket made for another purpose, as movies'
  routes do today.

## Alternatives rejected

- Keeping two formats, one per product. One format serves every route.
- Headers for authentication on media routes. Media elements cannot set them.

## Edge cases settled

- An HLS segment request carries the playlist's ticket and needs no ticket of its own.
- A personal ticket never starts anything more than 6 hours after it was issued, even while its
  session stays live. A stream it started keeps playing past that while the session is live.
- A shareable ticket names no principal, so it carries no user id into a cached URL.

## Tickets as built (amended 2026-11-04)

The tickets PR in phase 3 built the format, the issuing functions, and the session status, with no
server route using them yet (D50). The server's routes adopt them in phase 4.

- **One module.** `packages/contracts/src/ticket.ts` signs and verifies, and has no imports. The
  core's Convex functions, which run no Effect, and the server load the same file, so the two
  sides cannot drift. A test fails if the file gains an import. `ticket-vectors.ts` pins its bytes
  with MACs computed by Node's `createHmac`.
- **Format.** `t1.<kid>.<aud>.<iat>.<exp>.<purpose>.<kind>.<id>.<principal>.<mac>`, plain ASCII
  that needs no escaping in a URL. `iat` and `exp` are whole seconds. The principal is
  `s.<userId>.<sessionId>` for a personal ticket and `a` for a shareable one. The MAC is
  HMAC-SHA256 over the text before it, keyed with the raw key that `kid` names. One set of claims
  has one encoding, so every shareable ticket for one artwork in one bucket is the same string.
- **Purposes and resources.** The purposes are `play`, `download`, and `image`. A ticket names a
  `file`, a `track`, an `artwork`, or a radio station by id, or `photos` by the id of the person who
  sees them (ADR 0032). A shareable ticket is always `image` on `artwork`.
  Adding a kind means one line in `ticketResourceKinds`.
- **Keys.** `LAR_TICKET_KEYS` holds `<kid>:<key>` entries separated by commas, each key 32
  random bytes in unpadded base64url. The first entry signs, and every entry verifies. A key id is
  never reused for another key. To rotate, add the new key last wherever tickets are verified and
  on the core, then move it first on the core, then remove the old key once
  `TICKET_KEY_RETENTION_MS` (two artwork buckets plus a minute) has passed since it last signed.
  `scripts/dev-stack.sh up` sets a fresh key on the core when it has none.
- **Limits the verifier checks itself.** A personal ticket's `exp` is at most 6 hours after its
  `iat`. A shareable ticket's `iat` falls on a 7-day bucket and its `exp` two buckets later, so
  it admits for 7 to 14 days. These hold whenever a ticket is checked, not only when it is fresh.
- **Clock skew.** A ticket issued up to a minute ahead of the verifier's clock is accepted. Expiry
  gets no grace: a ticket is expired at its `exp`.
- **Checks in order.** Shape, key id, MAC (compared in constant time by WebCrypto's `verify`),
  audience, the limits above, purpose, resource, issue time, expiry, then the session for a
  personal ticket. A refusal names the first check that failed and never holds the ticket's text.
- **Live revocation.** Admitting a personal ticket asks the verifier's host whether its session
  is live. The core's `core/tickets:sessionStatus` answers for the server's watch. It reruns when
  the session or its user changes (sign-out, `endAll`, a key revoke) and gives the session's
  expiry. A subscription does not rerun as time passes, so the host's session reader answers
  `ended` once that expiry passes on its own clock. It is an internal function behind `core/lib/serverFacing.ts` until the server signs
  in with the `media-service` scope (ADR 0010).
- **Issuing.** Domain commands call `issuePersonalTicket` after their own access check. It caps
  the expiry at 6 hours and at the session's own expiry, and it refuses a lifetime under a second
  with `invalid_args` and a session that ends too soon for a one-second ticket with
  `unauthenticated`. It takes a mutation context, because a
  subscription keeps a query's result until the data the query read changes, so a query would
  hold an old personal ticket. `issueShareableTicket` works in a query, because its result
  changes only once a week. `core/ticketsProbe.ts` runs both for the stack tests until the first
  domain command issues tickets.

## Long playback and Cast (amended 2026-11-04)

The register left open how playback longer than a ticket, and a Cast receiver that keeps the URL
it was given, get a new ticket. D46 settles the principle, and this section settles how.

### Decision

- **A ticket admits a stream once.** The first request of a stream, such as an HLS playlist or
  the first byte range of direct play, is admitted with the ticket. The server keeps the
  admission with its stream.
- **The stream continues on its admission.** Every later request of that stream carries the same
  ticket, because the playlist copies its ticket onto each segment URL. The admission accepts it
  while the session is live, whatever the ticket's expiry. It compares the ticket with the one it
  admitted and reads neither the clock nor a key. The server keeps each admission with the one
  stream it started and finds it by that stream's id, never by the ticket, so an expired ticket
  continues only a stream that is still running.
- **No renewal.** No command or route trades a ticket for a new one. A stream that keeps playing
  needs nothing, so a Cast receiver never needs a new URL mid-movie.
- **A new start needs a fresh ticket.** A client that must start again after its ticket expired
  calls the domain command that started playback again. A Cast sender does this for its receiver
  and reloads it at the last position the receiver reported. The receiver holds no credential.
- **Only streams continue.** Downloads, artwork, and photos' files, videos too (ADR 0032), are
  admitted on each request, so an expired download ticket gets a new one from the download command.

### Consequences

- Playback of any length needs one ticket per start. A leaked URL can start nothing 6 hours after
  it was issued, and nothing at all once its session ends.
- Removing a key refuses new starts with its tickets but leaves running streams alone, because an
  admission does not use the key again. Ending the session is what stops a running stream.
- A server restart drops every admission. Players start again through the domain command. A Cast
  receiver shows a short reload.
- Movies' `playback.renewToken` has no successor in the core. The movies port's player stops
  renewing.
- A presentation query returns artwork URLs, and a subscription keeps a query's result until the
  data it read changes. A client that keeps one open for more than a week can hold expired artwork
  URLs. It passes the current bucket as an argument, so its subscription changes with the bucket,
  or it fetches again with a one-off query when an image is refused. On the dev stack, the server
  refreshed a cached result that read the clock within 22 seconds.
- Buckets start at the same instant for every artwork, so every artwork URL changes at once each
  week and image caches miss together. A household library fetches images again as people view
  them, so the core accepts that.

### Alternatives rejected

- Renewing mid-stream. Google's default receiver keeps its URL and cannot take a new ticket, and a
  custom receiver is out of scope (ADR 0018).
- Longer tickets for Cast. A leaked URL could start new streams for that long.
- Accepting any expired but authentic ticket on stream routes. A route could not tell a running
  stream from a new one, so an expired ticket would start streams forever.
- A route that refreshes tickets. The server would issue tickets with its own policy, and the
  core issues every ticket.

### Edge cases settled

- A seek inside a running HLS stream is a later request of that stream, even when the server
  restarts its encoder.
- A download resumed after its ticket expired needs a new ticket from the download command.
- A Cast session paused until the server drops its stream resumes through the sender's reload.

## The server admits tickets (amended 2026-11-10)

`p4-server-core` built ticket admission into the byte routes behind the routes' grant interface
(`PlaybackToken.Service`). On old movies the routes keep checking playback tokens; on the core
(`core/core-tickets.ts`) they admit tickets. The cutover switches which one the server runs.

- **Parameter.** A ticket travels in `ticket` (`TICKET_PARAM`). The grant interface names its
  parameter and builds media URLs with it, so a playlist copies the ticket it was given onto its
  segment URLs, and negotiation, downloads, and subtitles build URLs the same way.
- **A playback per start.** A personal ticket may name the one playback it starts, signed into it
  as an optional last part of its principal: `s.<userId>.<sessionId>.<playback>`, where
  `<playback>` is `[a-z0-9-]{1,64}`. A ticket that names none keeps its earlier bytes.
  `movies.play.start` names its `playbackId`, so every start has its own ticket even when two
  starts of one file by one session fall in the same second, and the server keys a start's stream
  sessions, session reports, and stream binding by that playback. Neither start's ticket reaches the
  other's stream, so neither can continue or stop it. For a ticket that names no playback the
  server keys by a digest of the ticket. Logs name the playback or the digest, never the ticket.
- **Starting.** Negotiation, direct play, subtitles, scrub thumbnails, and downloads admit the
  ticket with `TicketKeyRing.admit` for the purposes the route serves and the file the ticket
  names; the route then checks the file against its path, as before. A play admission is kept by
  its playback.
- **Continuing.** A playlist, a segment, a seek, and a stop name their stream. The server finds the
  stream's playback through the stream owner registry, by the stream's id, and continues that
  playback's admission with `TicketAdmission.continue`: the same ticket, a `play` admission, and a
  live session, whatever the ticket's expiry. Another start's ticket and a download ticket are
  refused (`other_ticket`). A stream that is not running has no admission to continue, so its
  ticket is admitted afresh and refused once expired.
- **Reads** start no encoder: direct play, which has no stream id, and a running stream's
  subtitles and scrub thumbnails. An expired play ticket keeps reading its playback's file while
  that playback has an open stream or was used within `STREAM_IDLE_SECONDS`. A start, such as a
  negotiation, never continues, and a download ticket is admitted on each request.
- **Ending.** One watch of `core/tickets:sessionStatus` per signed-in session serves every ticket
  and stream of it, kept a minute past its last user. A stream ends with `session-ended` when that
  watch answers ended or when the session's own expiry passes on the server's clock, and a play
  grant's expiry is the session's, so a stream never ends merely because its ticket expired
  (D46). The core reports no positions, so a live stream keeps its encoder on its requests and
  releases it after the idle time, as a stream with no reports always did.
- **Open responses end with the session.** A byte response a personal ticket admitted, such as
  direct play or a prepared download, streams from its file and is cut off when the session's
  watch answers ended, mid-body included, so a long response does not outlive a sign-out. Artwork
  admits shareable tickets, which name no session.
- **Downloads** are admitted on every request with byte ranges, so a cut transfer resumes with a
  new ticket from `core.downloads.fetch` (ADR 0019).
- **Artwork.** Artwork URLs on the core carry a shareable `image` ticket for the artwork's ticket
  id, `artworkTicketId(key)` in `@lar-media/contracts/artwork`: the unpadded base64url SHA-256 of the
  key, since a key can be longer than a resource id. The artwork route admits it on every request.
  Commands still return keys; the client-facing URLs with tickets come with the cutover.
- **Refusals** read in the old tokens' terms players already handle: an ended session is
  `PlaybackSessionEnded` (410), every other refusal `PlaybackTokenInvalid` (401) with a reason the
  old tokens had. A session the server cannot confirm within 5 seconds is refused as expired.
- **Logs.** The log redaction treats `ticket` as a secret field and query parameter and removes any
  ticket-shaped text, and a stack test greps the in-process server's log after it streamed.

## The movies client's side (amended 2026-11-10)

`p4-movies-cutover` moved the movies web client and the server onto tickets together.

- **Each start takes one ticket.** `movies.play.start` returns it, and it goes where old movies'
  playback token went: `NegotiateRequest.token`, seeks, stops, and media URLs.
- **The player never renews a ticket.** It starts again from the current position, with a new
  `movies.play.start` and so a new ticket, in two cases: a new negotiation answers
  `PlaybackTokenInvalid` with reason `expired`, or the server answers `PlaybackSessionEnded`.
- **A final `pause` report replaces old movies' `endSession`.** The core keeps no playback
  sessions, so the player's last `movies.play.report` is a `pause` at the position it stopped at.
- **Artwork fields in movies results are paths with a ticket.** Each holds
  `/artwork/<key>?ticket=<ticket>`: the key URL-encoded, and a shareable `image` ticket for
  `artworkTicketId(key)`. A client loads `LAR_BASE_URL` plus the path, and adds `&w=<width>` for
  a resize. `packages/platform/convex/movies/artwork.ts` rewrites every movies command's result in
  one place, by field name (`poster`, `backdrop`, `logo`, `still`, and `profile`), and only for a
  value shaped like an artwork key, since a stream's codec `profile` has the same name. A key that
  appears twice in one result is signed once. Stored rows and server functions keep bare keys.
- **`artworkTicketId` moved to `@lar-media/contracts/ticket`**, beside the rest of the ticket format.

## Receiver credentials (amended 2026-11-15)

`p6-cast` brought casting back. A Chromecast running Google's default receiver fetches its media
by URL and runs none of our code, so whatever its URLs carry, the TV holds, and so might its logs
and the network between. A personal ticket there could start a new stream of its file for up to 6
hours. So a receiver never gets the ticket: its URLs carry a receiver credential the media server
lends for the start, which continues only that start's playback and starts nothing.

### Decision

- **Lending.** A sender asks `POST /api/playback/receiver` (`CAST_ROUTES.receiver` in
  `@lar-media/contracts/cast`) with its start's ticket. The server admits the ticket as a start: for
  `play`, unexpired, with a live session, as a negotiation does. It answers a receiver credential,
  `r1.` and 32 random bytes in unpadded base64url, which it keeps in memory beside the playback the
  ticket started. Lending again for one playback replaces the credential lent before, so a sender
  lends once per start and reuses it.
- **Where it goes.** The credential goes where the ticket went: the `ticket` parameter of each URL
  the receiver loads (`withReceiverCredential`). A playlist copies whatever arrived in that
  parameter onto its segment URLs, so the receiver's segments carry it too.
- **What it admits.** Only requests with `within` set: a request of a stream its playback owns
  (a playlist, a segment), or a read of its playback's file (direct play, subtitles, a song's
  stream). It never starts anything: a negotiation, a seek, a stop, a download, and another
  lending refuse it, and so does a stream another playback owns.
- **How long it lasts.** As long as its playback's admission, while the session is live. Each
  request checks the session, an open response ends when the session does, and the sweep that
  forgets a playback (its ticket expired, no open stream, idle for `STREAM_IDLE_SECONDS`) forgets
  its credential with it. A server restart forgets every one.
- **Music.** The song route reads a song for a receiver credential as a read of its start: the
  credential reads only the song its start's ticket names, while the start is admitted, where a
  ticket needs to be unexpired on every request.
- **Logs.** Log redaction removes any credential-shaped text and the `ticket` parameter, and the
  server stack test greps the log for both.

### Consequences

- A leaked receiver URL starts nothing at all, and continues nothing once the session ends or the
  playback goes idle past its ticket.
- A paused cast that the server forgot, as after a pause that outlasts the idle time past the
  ticket's 6 hours, or a server restart, fails on the receiver's next request. The music sender
  sees the receiver fail, starts the song again with a new ticket, lends again, and loads where
  the TV was, as "Long playback and Cast" above has it. The movies sender hands playback back to
  the page, as old movies did when a TV's media failed, and the page starts again with a new
  ticket; casting again continues on the TV.
- The movies sender negotiates the receiver's stream with its own ticket and lends with the same
  ticket. A change after the ticket expired, such as another audio track hours in, takes a new
  `movies.play.start` while the TV plays, which the page's controller makes for it
  (`startHandedOff`), then a new lending.
- The music sender lends for each song's start, since each song has its own ticket.

### Alternatives rejected

- The ticket in the receiver's URLs, as before this amendment. A TV would hold a credential that
  starts streams.
- A shareable ticket for receivers. It names no session, so revoking the session could not stop
  the cast.
- A signed receiver credential, verifiable without server memory. It would outlive its playback
  and need its own expiry, where an in-memory one ends with the admission it continues.
- Lending as renewal. The core still issues every ticket; a credential is narrower than the ticket
  it was lent for and never outlives the playback that ticket started.

### Edge cases settled

- A credential lent before the receiver reloads for a new generation stays valid: the new
  playlist URL gets the same credential in place of the ticket the seek answered with.
- A credential presented to the lending route, or with a download purpose, is refused.
