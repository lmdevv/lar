# Guest links

A person shares one movie, show, episode, file, song, or album with someone who has no account,
through a link that ends by itself (the backend also accepts a group-session target, though web
`/guest` opens item links alone). The install configures `LAR_GUEST_URL` on a host of its own for
the guest door; an owner or admin decides whether the server makes guest links at all and which
members may make them, and can see and revoke everyone's. A maker creates, lists, and revokes links
from a movies title page, a movies iOS title sheet, or a music album or song menu, beside the
terminal commands. The account client governs them. A guest opens one on the guest door and watches
only its target in Lar Movies or listens to it in Lar Music.

## Sub-features

- `guest-policy` turns guest links on or off for the server once `LAR_GUEST_URL` is configured.
- `guest-allow` lets a member make guest links, or stops them.
- `guest-create` makes a link from a title page or an album or song menu, or the CLI, for 1 to 30 days.
- `guest-list` shows the maker's links for the current item in its dialog; the CLI lists all their links, and for an admin everyone's.
- `guest-activity` shows who opened a link.
- `guest-revoke` ends an open link in its item's dialog or the CLI; an admin may also end anyone's in Admin, Guests.
- `guest-open` takes a display name, redeems the link, and resumes the guest on reload.
- `guest-movies` shows the shared movie, show, episode, or file and plays its permitted versions.
- `guest-music` plays only the shared song or the permitted songs of the shared album.

## How to get to it (user POV)

- The account client's Admin, Guests (`/admin/guests`): the switch `Allow guest links`, the
  read-only `Guest address` from `LAR_GUEST_URL`, `Agents` (`Allow agents from the internet`), and
  `Everyone's links` with each link's `Activity` and `Revoke`.
- Admin, Users, a member's `Manage <username>`, then `Allow guest links` or `Stop guest links`.
- Movies on the web: open a movie or show, then `Guest link` beside My List. A show shares the whole show.
- Movies on iOS: open a movie or show, then `More`, `Guest Link`. The separate `Share` action
  sends the title's web address to someone with an account.
- Music: open an album, its `More actions` menu, then `Guest link`; a playable song's menu has the same action.
- Terminal: `lar auth guests status|current`, `lar auth links create|list|activity|revoke`,
  `lar admin guests configure|allow`.

## Driving it with verify-media

Preconditions:

- A side started with `$S up --guest-door` (which sets `LAR_GUEST_URL=http://guest.localhost:<port>` on
  a host distinct from `localhost`), `$S doctor` passes, and the side holds the seed. On a side
  without `--guest-door`, `Allow guest links` is disabled and reads
  `Set LAR_GUEST_URL to allow guest links.`
- An account page as Lucía, `$S browser sign-in --app account --page owner`. `<port>` is the
  side's port.
- A member made for this recipe, so no seeded person loses their sign-in at the end:
  `$S browser create-account --page owner --username guestprobe`, then
  `printf %s password123 | $S cli --as guestprobe -- auth login --server
  http://localhost:<port>/convex --username guestprobe`. They see the `Shows` library, which is
  shared with everyone.

- **Off by default.** `$S cli -- auth guests status` prints `"enabled": false`,
  `"address": "http://guest.localhost:<port>"` (or `null` without `--guest-door`), and `"mayShare": false`.
- **Turn on.** Run `$S browser open --page owner /admin/guests`: `Guest address` shows the
  read-only `http://guest.localhost:<port>`. Run
  `$S browser click --page owner --role switch --name "Allow guest links"` and
  `$S browser click --page owner --in region="Guest links" --role button --name Save`. A toast reads
  `Guest links are on`, and `$S cli -- auth guests status` prints `"enabled": true`,
  `"address": "http://guest.localhost:<port>"`, and `"mayShare": true` for Lucía.
- **A member needs leave.** With Caminandes' id from `$S cli --as guestprobe -- movies titles
  search --query caminandes`, `$S cli --as guestprobe -- auth links create --target
  '{"kind":"item","item":{"domain":"movies","ref":{"type":"title","id":"<id>"}}}'` exits 4 with
  `An admin has not let you share with guests`. On `/admin`, click `--role button --name "Manage
  guestprobe"` and `--role button --name "Allow guest links"`: a toast reads `guestprobe can make
  guest links`, and `$S cli --as guestprobe -- auth guests status` prints `"mayShare": true`.
- **Movies on iOS.** On a side with a guest address and guest links enabled, open a title's
  `More` sheet as a member without permission. Only `Share` appears for sharing. Grant the
  member permission in Admin and check that `Guest Link` appears in the open sheet. It also
  appears for an owner or admin. Open it, change the expiry from 7 to 6 days and tap `Create Link`.
  Check the title and expiry with `$S cli --as guestprobe -- auth links list --whose mine`.
  Cancel `Share Link`, then tap `Copy Link`. Check that it reads `Copied` and the list still
  has one new link. Revoke the link on the web and check that both actions disappear.
  Keep the system share sheet and clipboard contents out of recordings.
- **Web create, copy, list, revoke.** On the after side, open a movie or show as Lucía and
  click `Guest link`, or open an album in music and choose `Guest link` in `More actions`.
  Before creating anything, use `browser eval` to add a stylesheet hiding the field
  `[data-sensitive="guest-link"]` (`visibility: hidden !important`). Keep this stylesheet for every screenshot and every
  recording frame; add it again after navigation. Never snapshot or print the input value.
  The dialog names the item, starts `Expires in days` at 7, and accepts whole days 1 through 30.
  Click `Create link`, check the field's origin against the configured guest address inside
  `browser eval` and return only a boolean, then click `Copy`: it reads `Copied`.
  `Your guest links` lists this item's new link as `Open` with its expiry. Check
  `$S cli -- auth links list --whose mine` for that target and `"state": "open"` (this command
  never returns the secret). Close and reopen the dialog: `New guest link` is gone, while the
  row stays. Click its `Revoke`: the row reads `Revoked`, and the CLI's list agrees.
  Repeat for an album and capture desktop and phone sizes. Record any flow only after the
  masking stylesheet is installed.
  As Aiko, who has no permission to share by default, these entries are absent even when guest links are on.
- **Dialog lifetime.** With a title dialog open, switch between desktop and phone sizes: the
  dialog and its masked one-time address stay. Open a song's guest dialog from a playlist, create a link, and remove that
  song from the playlist in another signed-in page. The row disappears, but the dialog and its
  masked one-time address stay, and Copy still works. Revoke that link from Admin, Guests: its
  row becomes Revoked and both the address and Copy disappear. Turning guest links off closes
  the dialog; turning them back on never reopens it. A pending Create keeps the dialog open and
  disables another Create until the server answers.
- **Create (CLI).** The same `auth links create` now prints `linkId`, `expiresAt` seven days on, and a
  `url` of the form `http://guest.localhost:<port>/guest#mg_…`. Send its output to a file in the side's
  state folder, never to the terminal. A music album takes `"domain":"music"` and
  `"type":"album"`, and `--expires-in-days 1` shortens it.
- **List.** `$S cli --as guestprobe -- auth links list --whose mine` shows the link with
  `"madeBy": "guestprobe"` and `"state": "open"`. `--whose everyone` exits 4 for a member with
  `Only an admin can list everyone's guest links`, and lists it for Lucía. On `/admin/guests`, the
  list `Everyone's links` reads `guestprobe · Movies item Open · made <time> · ends <time>`.
- **Activity.** Click `--in region="Everyone's links" --role button --name Activity`: the row reads
  `Nobody has opened it.` `$S cli -- auth links activity --link-id <linkId>` prints an empty
  `page`.
- **Open.** On a page that isn't signed in, open the full guest URL (`$S browser --app account
  --page guest open "http://guest.localhost:<port>/guest#<link>"`) read from its private file, never
  printed: it shows `Open as a guest` and a `Display name` field. Before capturing, verify that the
  address has become `http://guest.localhost:<port>/guest`, with no fragment. Fill the name and click
  `Open`: a movie link goes to `/movies/guest`, showing the title and `Shared by guestprobe`. If
  someone is signed in, `Replace this sign-in?` names them; `Cancel` keeps them signed in.
- **Household safety.** On a household tab, open `/guest` without a code and click `Leave`:
  that tab returns home and a second household tab stays signed in. A fresh guest link asks
  before replacing the exact session shown. Another tab's new sign-in requires fresh consent;
  a sign-in that wins during redemption stays signed in and the entrance stops for `Continue`.
- **Music guard.** With a movie guest signed in, opening `/music` on the guest door returns `404`
  (Caddy serves only `/music/guest` and static assets there), and opening `/music/guest` on the
  guest door (or `/music` on the household origin) replaces it with `/movies/guest` on the shared
  item without showing music's library, search, or settings.
- **Movies playback.** Make a movie link with Lucía's CLI and the movie's title id. On a new
  signed-out guest page, open its full `http://guest.localhost:<port>/guest#…` URL, enter a display
  name, click `Open`, then `Play`, and use `$S browser wait-video --page guest --past 2`. Hover
  `--testid player-video`, press `ArrowRight`, and wait for playback past the seek. Audio,
  subtitles, quality, versions, fullscreen, speed, sleep timer, stream info, and casting
  (`Watch on TV`) work in the guest player. Search, account navigation, downloads, settings, and
  watch-together are absent. Reload, then run `auth links activity --link-id <id>`:
  exactly one guest remains. A show link lists its seasons and episodes; click an episode to play.
  Back from a show episode returns to the shared show and its episodes.
  An episode or file link shows no siblings or episode picker. Opening `/movies/title/<id>` on the
  guest door returns 404 (or redirects to `/movies/guest` on the household origin). A music target
  opens `/music/guest`.
- **Music guest.** As Lucía, open Vienna Blue in music, then its album menu and Guest link.
  Mask `[data-sensitive="guest-link"]` before Create link. Read New guest link into a private
  file with browser `eval` and the Node filesystem, returning only a boolean; never print it.
  On a new signed-out account page, open that full guest URL, wait for Display name, and confirm the
  fragment is gone before recording or taking screenshots. Fill a name, click Open, and wait
  for `/music/guest`. The page shows Vienna Blue, Doc & Lena Selyanina, the year, art, who
  shared it, when it ends, and only its songs. Click Play and run `wait-audio --page guest
  --past 2`. Next plays Doppelgänger, Previous returns within the album, and Seek moves the
  position. No navigation, search, likes, playlists, devices, casting, Jams, settings, or
  downloads appear. Opening `/music/albums` on the guest door returns 404 (or returns to
  `/music/guest` on the household origin).
  Make a song link from a song menu: its queue has one song and Next is disabled. A household
  page opening `/music/guest` returns to `/music`. Revoke the album link in Lucía's CLI:
  the guest's audio stops and This link isn't available replaces the player. Guest sessions
  also end at expiry on the server's clock, including buffered audio; the browser's clock does not
  end a link. Capture the guest entrance and player at desktop and phone sizes with real audio
  proven by `wait-audio`.
- **Revoke while watching.** With the guest playing, revoke the link from its maker's CLI.
  The guest video disappears and `This link isn't available` appears, as it does at expiry.
- **Revoke.** Click `--in region="Everyone's links" --role button --name Revoke`: the row reads
  `Revoked`, with no confirmation, and the maker's list shows `"state": "revoked"`. From the terminal,
  `$S cli -- auth links revoke --link-id <linkId>` prints `null` and does the same.
- **Stop a member.** On `/admin`, under `Manage guestprobe`, click `--role button --name "Stop
  guest links"`. A note reads `guestprobe is signed out, and every guest link they made stops
  working.`; its `--in note --role button --name Stop --exact` leaves the toast `guestprobe can't
  make guest links`, their links `"state": "dead"` in Lucía's `--whose everyone` list, and their
  CLI's next command at exit 3.
- **Turn off.** Click the switch again, then `Save`: a toast reads `Guest links are off`, and
  `auth guests status` prints `"enabled": false` and `"mayShare": false` for everyone.
- **Proof.** `$S browser screenshot --page owner --path captures/verify/<run>/after/guests/admin-guests.png`
  with a link in the list. The list shows no link address, so it is safe to capture.

## Gotchas

- A link's address is its secret. Never print `auth links create`'s output, and never capture a
  page whose address bar or body shows it. The guest entrance removes `/guest#…`'s fragment
  before rendering; the code stays only in memory until redemption.
- The `Allow guest links` switch changes nothing until `Save`. `LAR_GUEST_URL` must use a host
  distinct from `LAR_BASE_URL` (`--guest-door` sets `http://guest.localhost:<port>` beside `localhost`).
- Stopping a member signs them out everywhere. Never try it on a seeded person: their CLI session
  and pages go with it.
- `guestprobe` stays on the side as a sixth person in Admin, Users. On a second run the account is
  there already: skip `create-account` and sign its CLI in again.
- Turning guest links off ends every link for good; turning them on again brings none back.
- A link names one item. A playlist is not a target, and a session link shows
  `This link isn't available` in web `/guest`.
- A title id that isn't one makes `auth links create` fail with `The server failed while running
  core/guests/links:create`, exit 1, where a missing title should read as not found.
- On `/admin/guests`, a revoked row reads `Revoked · made <time>` (with no expiry date), while the
  item dialog lists each row's `Expires <time>`.
