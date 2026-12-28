# 0003. Make every account a user who signs in with a username and password

- Status: Accepted, 2026-11-03. Amended 2026-11-04 with how accounts were built, 2026-12-04
  with sign-in invites, and 2026-12-24 with account suspension, reactivation, and permanent
  deletion.
- Decisions: D12, D13, D15

## Context

Movies has accounts that own profiles, with a Netflix-style picker, per-profile PINs, and kids
profiles. Music has users and no profiles. Both use Convex Auth with a password provider. Movies
stores invite codes hashed. Music stores them in plain text and has admin reset links. The merged
product needs one model for who a person is and how they get in.

## Decision

- **Users only.** Everything belongs to a user. Movies' profiles are removed. The Netflix-style
  picker stays as UI, and each tile is a real user with their own credential. The number of users
  has no limit.
- **Username and password.** A user signs in with a username and a password. The product collects
  no email and offers no passkeys, no two-factor, and no SSO. Usernames are unique,
  case-insensitive, and changeable. History follows the user id, not the username.
- **The first user is the owner.** The first user is an admin with an owner flag. No other admin can
  remove or demote the owner. The owner can hand ownership to another user.
- **New users come from an admin.** An admin sends an invite link, and the new user picks a
  username and password. Or an admin types a username and password for them. There is no open
  sign-up and there are no temporary passwords.
- **Passwords and recovery.**
  - Every user can change their own password.
  - Admins issue one-time reset links.
  - The owner recovers with `lar admin reset-password <user>`, run on the server host.
- **Invite codes** are stored hashed and expire after a configurable time.

## Consequences

- Movies' profile tables, PINs, and profile-scoped history go away in the port. Watch history,
  progress, and lists key on the user id.
- Kids become users with restrictions (ADR 0005). Locks on a shared device replace profile PINs
  (ADR 0006).
- Renaming a user changes nothing they own.
- The owner can always get back in from the server host, even when no admin can sign in.

## Alternatives rejected

- Profiles under an account. Every tile in the picker is a user instead, with its own credential.
- Email sign-in, passkeys, two-factor, and SSO. None is collected or offered. Convex Auth v1 has no
  passkeys, two-factor, or generic OIDC (ADR 0004).
- Open sign-up and temporary passwords.
- Plain-text invite codes, as music stores them today.

## Edge cases settled

- `Alice` and `alice` are the same username.
- A username is ASCII, so no two look alike. It starts with a letter or a digit and holds 1 to
  32 letters, digits, dots, dashes, and underscores. A password has 8 to 256 characters.
- A changed username keeps its history, because history follows the user id.
- An admin cannot remove or demote the owner. Only the owner hands over ownership.
- A forgotten owner password is reset from the server host with `lar admin reset-password`, not
  through a link.
- An expired invite code no longer works.
- A sign-in invite works once and for 15 minutes. A password change, a sign-out everywhere, or a
  reset of its person or its maker ends it.
- Only the owner makes a sign-in invite for the owner.

## Accounts as built (amended 2026-11-04)

The first accounts build settled the owner's shape, how the first user comes to exist, and what
each link and password event does. The code is in `packages/platform/convex/core/accounts/`.

- **The owner is a role.** A user's `role` is `owner`, `admin`, or `member`. The owner is the
  admin who holds the server, so D15's owner flag is the role value `owner`, and no row can mark a
  member as the owner. `insertUser` in `accounts/users.ts` makes every user. It refuses a second
  owner, and it refuses anyone but the owner while the server has none.
- **First-run setup.** The first user comes from the `setup` sign-in, which works only while the
  server has no owner. `core.server.info` returns `hasOwner`, so a client knows to show setup. Two
  setups that race both read the empty owner index, so Convex retries the later one, which then
  finds an owner and is refused with `conflict`. Whoever reaches a fresh server first can claim
  it. Both old products had the same window.
- **Who changes whom.** An admin can make someone else an admin or a member and send them a reset
  link. Nobody changes the owner's role, sends the owner a reset link, or changes their own role.
  Only the owner hands over ownership. The handover patches both users in one transaction, and
  the old owner stays an admin. The account rows of the permission policy hold these rules
  (`convex/core/permissions/policy.ts`, ADR 0005). A demotion
  ends every session and API key the person has, so a key made with `admin` cannot hold it again
  after a later promotion. The invites and reset links the person made also stop working for good.
- **Invites.** An invite code is `mi_<inviteId>.<secret>` with 32 random bytes of secret. The
  `invites` table stores only the secret's SHA-256, and a lookup by id compares it in constant
  time. An invite is a join invite, which makes a new user, or a sign-in invite, which signs an
  existing user in (amended 2026-12-04). Both kinds share the table, the code, the `/invite#`
  link, the `invite` sign-in, the lookup, the list, and revoke. A join row holds `role`; a
  sign-in row holds `userId` and `userSessionGeneration`.
  - `core.accounts.invites.create` makes a join invite. The admin picks the role and 1 to 30
    days, 7 by default. It works until it expires, is accepted, or is revoked, and only while its
    maker is an admin whose sessions have not ended since they made it.
  - `core.accounts.invites.createSignIn` makes a sign-in invite, so a phone that scans its link
    as a QR code lands signed in. Anyone may make one for themselves from a session that holds
    every scope their role allows, a password or device grant session; a device sign-in approved
    with fewer scopes is refused, so it cannot mint a session that holds more. For someone else,
    the maker must be able to send them a reset link (`resetPassword` in the policy), so admins
    make them for anyone but the owner. It works once, within 15 minutes. Like a reset link, it
    stops working when the person's sessions end for any reason or the maker's do, and when a
    maker other than the person can no longer reset the person's password. Unlike a reset link,
    it leaves the person's password and sessions as they are; the session it opens shows in the
    person's own sessions list.
  - The `invite` sign-in takes the code with the username and password the invitee picked for a
    join invite, and the code alone for a sign-in invite; the other kind's shape fails
    `invalid_args`. One call makes the user and signs them in, or signs the person in. Either way
    the session is a `password` session, so a phone issues its device grant (ADR 0006). A taken
    username leaves a join invite open.
  - Accepting, redeeming, or revoking deletes the row, and the hourly sweep deletes expired ones.
  - `core.accounts.invites.lookup` shows a landing page the kind, the inviter, and the role or
    the person's username, and refuses a dead code with `expired`. `core.accounts.invites.list`
    shows the same for each invite whose people still back it.
- **Admin-made users.** `core.accounts.users.create` takes the username, password, and role an
  admin types. The person signs in with them, and nothing forces a change later.
- **Reset links.** `core.accounts.resetLinks.create` returns `mr_<resetLinkId>.<secret>`, stored
  and compared the same way. A link works once, within 24 hours. It records the person's session
  generation, so it stops working when their sessions end for any reason. It also stops when its
  maker can no longer manage the person, for example when the person became the owner, and when
  the maker's sessions end. The `reset` sign-in sets the new password and signs the person in.
- **A link lives only as long as the sessions that made it.** API keys cannot make invites or
  reset links, so every link comes from a password or device session, and each such session is
  live only while its generation equals the maker's `sessionGeneration` (ADR 0004). Each link
  records the maker's `sessionGeneration` (`invites.inviterSessionGeneration`,
  `resetLinks.makerSessionGeneration`), and its lookup and its redemption refuse it once the two differ.
  A device approval already records the approver's generation the same way (ADR 0004).
  - A demotion that loses `admin` ends the maker's sessions, so their links never work again,
    even if they are promoted back before the links expire. Someone holding a stolen admin
    session cannot keep a link for later.
  - Changing a password, ending every session, and both resets also end the maker's links. These
    are what a person does about a stolen session, and nobody can list or revoke a reset link, so
    they void what a thief made with it. An admin who does one of these makes their open invites
    again.
  - Handing over ownership moves no generation. The old owner stays an admin, and an admin can
    make every link an owner can.
  - Each check compares two numbers on rows the lookup already reads. A generation only grows, so
    nothing makes a dead link work again.
- **Password events.**

  | Event                              | Needs                                           | Ends                                                                | Keeps                           |
  | ---------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------- | ------------------------------- |
  | `core.accounts.me.changePassword`  | the current password, which takes a sign-in try | other password and device sessions, open links for or by the person | this session, API keys          |
  | The `reset` sign-in                | the link                                        | every session, API key, and link for or by the person               | nothing; it opens a new session |
  | `core/accounts/host:resetPassword` | the deployment admin key                        | every session, API key, and link for or by the person               | nothing                         |

  Both resets fill the person's sign-in tries again, so someone locked out by wrong guesses gets
  in at once.

- **The server host.** `lar admin reset-password [user]` will run the internal action
  `core/accounts/host:resetPassword` with the deployment admin key. Without a username it resets
  the owner. The internal action `core/accounts/host:createUser` makes a user as an admin would,
  and `insertUser` refuses it until setup.
- **Renames.** Each person renames themselves with `core.accounts.me.rename`. Sessions, keys, and
  everything keyed on the user id stay theirs, and the old name signs nobody in.
- **No open sign-up.** Once the server has an owner, a person becomes a user only through an
  invite or an admin. The commands a caller with no session can reach are `core.server.info`,
  `core.auth.deviceCodes.start`, and the two link lookups. A test in `packages/commands` fails when
  that list grows.
- **Account lifecycle.** Suspending, reactivating, and permanently deleting accounts are built
  through `core.accounts.users.suspend`, `core.accounts.users.reactivate`,
  `core.accounts.users.remove`, and `core.accounts.users.deletionStatus` (see "Account
  suspension, reactivation, and permanent deletion" below).

Rejected in this build:

- An `owner` boolean beside the role. It could mark a member as the owner.
- Setup only from the server host. The first visit would need a shell on the server.
- Account commands followed by a password sign-in. Accepting an invite would take two calls and
  two Scrypt runs. One Scrypt run takes about 140 ms here, and it is most of what accepting an
  invite costs (ADR 0004).
- One table for invites and reset links. They share no list or revoke, and ADR 0023 names
  `invites`.
- A table, code prefix, and sign-in of their own for sign-in invites (2026-12-04). Clients show
  one invite link, so both kinds share the lookup, list, and revoke.
- A `kind` field on every invite row (2026-12-04). Convex checks stored rows against the schema
  on deploy, so a required field refuses the join invites a server already holds; the two row
  shapes are told apart by `role` and `userId`.
- Checking only the maker's current role when a link is used. A link whose maker lost admin
  worked again once the maker was promoted back before it expired.
- A counter that moves only when the maker loses admin. A password change would leave working
  every link a thief made with a stolen session.
- Deleting every link a maker made when they lose admin. It needs an index by maker and batches
  across calls to stay inside Convex's limits, and a promotion back that lands before the last
  batch revives the links not yet deleted.

## Display names and a person's own credentials (amended 2026-11-12)

The movies port dropped three things old movies had, because the core lacked the data. This
amendment brings them back as a port, not new features (D62).

- **Display names.** Old movies greeted a person by their profile's name. A person now has an
  optional `displayName` beside the username. It is the name clients show in greetings, in the top
  bar, and in the admin user lists, and every client falls back to the username when it is
  absent. A shared device's picker and its unlock screen keep showing usernames: old movies'
  picker listed one account's own profiles, while the core's lists everyone on the server, and a
  display name nobody checks for uniqueness would let one person's tile pass for another's. `core.accounts.me.setDisplayName` sets or clears the caller's own.
  It refuses API keys, as renames do. The name is printable and at most 80 code points
  (`DISPLAY_NAME_MAX`), the bound old movies took for a profile's name; device, group, library,
  and key names keep their own 64. Signing in still takes the username only. Admins see a display name but do not set someone else's, since old movies let
  only the account holder name its profiles.
- **A person's own sessions.** `core.auth.sessions.list` lists the caller's live sessions, newest
  first: each browser, app, device sign-in, shared-device tile, and API key's sign-in, with the
  device it is on and the name its device, key, or device sign-in gave. A key opens a session on
  each sign-in and keeps its newest 100, so a page runs through them under the read budget with
  exact cursors. The account client lists them all, as old movies' web did, and says a key signs in
  again on its next use; the iOS app leaves key sign-ins to API Keys, as old iOS did.
  `core.auth.sessions.end` signs one out through `endSession`, the machinery every other sign-out
  uses. An app on a phone whose own session ends asks for the password again while the phone's
  grant stands (D59). Revoking the grant itself stays `core.devices.deviceGrants.revoke`.
- **A person's own API keys.** `core.auth.apiKeys.list` lists the caller's keys that still work
  or ran out, newest first, with their name, scopes, creation, expiry, and last use, never the
  secret or its hash. A key records `lastUsedAt` each time it signs in, as old movies did. A key
  needs at least one scope, as old movies required, and the account client starts a new one with
  browse and play. Keys ended by End all wait for the purge, and the list leaves them out at
  once.
- **Access.** All three go through the `credential` rows of `can()` (ADR 0005): only the person
  lists or ends their own sessions and keys, from any session holding `account`. Admins and the
  owner see a `not_found`, as for someone's device grant. `sessions.endAll` and `apiKeys.endAll`
  ask the same rule. Both lists page through
  `paginateAtMost`, sized from the per-call read budget: a key row costs one read, and a session
  row up to three (its row, and its device and the grant that names an app on no device, or the
  key that signed it in).

## Account suspension, reactivation, and permanent deletion (amended 2026-12-24)

Accounts support reversible suspension and irreversible permanent deletion, both gated by `can()`
in `core/permissions/policy.ts` and `refusesKeys: true`.

- **Schema and state.** Only `admin` and `member` user rows carry an optional `suspendedAt`
  timestamp. The `owner`, `guest`, and `service` shapes omit it, so the schema prevents suspending
  the server owner, a guest, or a service principal. `core.accounts.users.list` reports each
  person's `status` (`"active"` or `"suspended"`) and `suspendedAt`.
- **Permissions and lockout protection.**
  - Nobody can suspend, reactivate, or delete themselves (`self: "refuse"`), and nobody can
    suspend, reactivate, or delete the `owner` (`target-role`).
  - Only the `owner` can demote, suspend, reactivate, or delete an `admin` (`adminTargets:
    "owner"`). Admins manage `member` accounts only.
  - Promoting, demoting, handing over ownership to, issuing reset or sign-in links for, adding to
    a group, granting resource access to, listing on shared devices, or granting guest-link
    privileges to a suspended account are refused until the account is reactivated.
  - `core.accounts.users.remove` declares `tool: "never"` so MCP agents never receive permanent
    account deletion as a tool.
- **Suspension and reactivation.**
  - `core.accounts.users.suspend` is idempotent. Suspending an active account sets `suspendedAt`,
    calls `endUserCredentials` (bumping both `sessionGeneration` and `keyGeneration`), ends any
    live group sessions the person hosts, drops their group-session memberships, and releases any
    shared-device tile they hold.
  - All user data stays intact during suspension (watch progress, viewings, lists, playlists,
    likes, stars, plays, listening stats, queue, radio stations, settings, downloads metadata,
    group memberships, grants, password, unlock code, and restrictions).
  - Sign-in is blocked across every provider (`password`, `apiKey`, `mcpOAuth`, `deviceCode`,
    `grant`, `tile`, `invite`, `reset`). On `password`, Scrypt runs before checking suspension so
    unknown usernames and wrong passwords still return `unauthenticated`; a valid password for a
    suspended account returns `forbidden`.
  - Suspended accounts disappear from `core.accounts.directory.list`, shared-device pickers, and
    active guest-link standing.
  - `core.accounts.users.reactivate` is idempotent and clears `suspendedAt`. Because
    `sessionGeneration` and `keyGeneration` stay bumped, pre-suspension sessions, refresh tokens,
    API keys, OAuth grants, device grants, device codes, tile approvals, sign-in invites, reset
    links, and guest share links stay dead after reactivation.
- **Permanent deletion.**
  - `core.accounts.users.remove` requires `confirmUsername` to match the target's exact username.
  - The mutation atomically deletes the `users` row, `passwords`, `unlockCodes`, `userSettings`,
    `groupMembers`, known `rateLimits`, and live presence (`togetherMembers`, hosted live
    `togetherSessions`, shared-device tiles), then inserts an `accountDeletions` record and
    schedules `core/accounts/deletion:step`.
  - Deleting the `users` row immediately revokes every live session, reactive ticket watch
    (`sessionStatus` and `music/radio:access`), `/mcp` session check, guest link, and sign-in
    path, and frees the username.
  - `core/accounts/deletion:step` runs bounded, idempotent, retry-safe batches across
    `authSessions` (and `authRefreshTokens`), `apiKeys`, `deviceGrants`, `invites`, `resetLinks`,
    `tileApprovals`, `unlockStrikes`, `deviceSettings`, `downloads` (decrementing live device
    quota counters), `shareLinks` (and their guest users, sessions, and seats), `grants`, movies
    private tables (`watchProgress`, `moviePlaybackStarts`, `viewings`, `myList`, `watchMarks`),
    and music private tables (`playlists`, `radioStations`, `radioFavorites`,
    `radioRecentStations`, `musicSleepTimers`, `playQueues`, `playQueueEntries`, `likes`,
    `trackStars`, `plays`, `trackPlays`, `albumPlays`, `artistPlays`, `listens`).
  - Shared resources and other users' data are preserved. Private playlists, private video
    playlists, and private or preview radio stations are deleted along with their items inside the
    deletion stages before the run reaches `done`. Sole-managed libraries and shared radio stations
    transfer `manage` (and `ownerId`) to the server owner; sole-managed shared playlists and video
    playlists transfer `manage` (and `ownerId`) to an active collaborator (`edit`, then `view`),
    falling back to a suspended collaborator on non-household shares (preserving ADR 0005 privacy
    from the server owner) or to the server owner on household shares. Original media files on disk
    are never modified.
  - `core.accounts.users.deletionStatus` reports stage, cleaned row count, and timestamps for a
    deletion run. Its dedicated hourly cron (`core/accounts/deletion:recoverAndSweep`) resumes
    stalled runs after 5 minutes and sweeps completed `accountDeletions` records after 7 days.
