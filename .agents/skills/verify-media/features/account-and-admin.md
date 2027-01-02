# Account and admin

The account client at `/` is where a person manages themselves and an owner or admin manages the
server, for movies and music alike: their name and password, the devices and API keys signed in as
them, approving a device that shows a code, and for admins the people, groups, libraries, jobs,
devices, guests, server, and backups. The `lar` CLI's `auth` and `admin` groups do the same.

## Sub-features

- `account-home` greets the person at `/home` with links to `Movies` and `Music`.
- `account-name` sets the name every app shows in place of the username.
- `account-devices` lists the person's signed-in devices and signs one out.
- `account-add-device` makes a sign-in link to yourself with its QR code, which signs a phone in.
- `account-api-key` makes a key with chosen scopes, shows it once, and revokes it.
- `account-connect-agent` gives the setup that connects Claude Code, Codex, Executor, or another MCP
  client: a prompt for the agent, a browser sign-in, or a key made on the page.
- `account-oauth` asks the person before an agent that signs in through the browser gets access, with
  the permissions they pick, and lists it under API keys to revoke.
- `account-approve-device` signs a device in from the code it shows.
- `account-sign-in-phone` signs a browser in from the sign-in page with a code a phone approves.
- `account-invite-switch` asks before an invite signs out someone else signed in on the browser.
- `admin-sign-in-link` makes a person's sign-in link with its QR code, beside their reset link.
- `admin-suspend` stops a person's sessions, keys, and links at once and keeps their data, and
  reactivates them.
- `admin-delete-account` removes a person for good after their username is typed.
- `admin-kid-limits` changes a member's highest movie age, and what they see follows.
- `admin-groups` makes a group, adds people to it, and shares a library with it.
- `admin-library` shares a library, scans it, shows its folders, and for music libraries links to
  `Artist credits` (`/admin/libraries/<id>/credits`).
- `admin-jobs` lists the server's jobs, with a filter for the failed ones.
- `admin-shared-device` makes a device shared or personal, and resets a shared device's unlock code.
- `admin-guests` turns guest links and internet agents on and off when `LAR_GUEST_URL` is set.
- `admin-server` shows the media service, hardware transcoding, update checks (`Check for updates`),
  and database the server runs, plus the server's address as a QR code.
- `admin-backups` backs the database up on demand and lists the backups.

## How to get to it (user POV)

- `/home` after signing in at `/`, and its `Settings` link. The `Settings` navigation then lists
  `Settings` (name, username, password, unlock code, shared devices, and playback preferences),
  `Devices`, `API keys`, `Agents`, and `Approve a device` under `You`, and for an owner or admin
  `Users` (including `Make a reset link` for `/reset`), `Groups`, `Libraries` (including
  `Artist credits` for music libraries), `Jobs`, `Devices`, `Guests`, `Server`, and `Backups` under
  `Admin`.
- Paths: `/settings`, `/devices`, `/api-keys`, `/agents`, `/device`, `/admin`, `/admin/groups`,
  `/admin/libraries`, `/admin/jobs`, `/admin/devices`, `/admin/guests`, `/admin/server`, and
  `/admin/backups`.
- Terminal: `lar auth sessions list`, `lar auth api-keys list`, `lar auth login`,
  `lar admin users list`, `lar admin users suspend <user-id>`,
  `lar admin users reactivate <user-id>`, `lar admin groups list`, `lar admin jobs list`, and
  `lar admin backups list`.

## Driving it with verify-media

Preconditions:

- `$S doctor` passes, and the side holds the seed.
- An account page as Lucía, `$S browser sign-in --app account --page owner`, which prints
  `signed in as lucia` and ends on `/home`. Each step below takes `--page owner` unless it names
  another page.

- **Home.** `$S browser snapshot --page owner --in main` holds the heading `Hi, lucia.` and the
  links `Movies` and `Music`.
- **Name.** As Sam, so the owner's name stays as the other recipes expect: `$S browser sign-in
  --app account --page sam-acct --username sam`, `$S browser open --page sam-acct /settings`,
  `$S browser fill --page sam-acct --in region=Name --role textbox --value "Sam R."`, and
  `$S browser click --page sam-acct --in region=Name --role button --name Save`. `/home` then
  reads `Hi, Sam R..`, `$S cli --as sam -- auth sessions current` shows `"displayName": "Sam R."`,
  and a movies page of Sam's has the button `Sam R.: switch person`. Fill the field with an empty
  value and `Save` to clear it.
- **API key.** Open `/api-keys`, click `--role button --name "Create key"`, run
  `$S browser fill --page owner --in region="Create key" --label Name --value "verify probe"`, and
  click `--in region="Create key" --role button --name "Create key"`. The region `Key created`
  shows the key once, and the list `API keys` gains `verify probe` with its scopes, `Browse
  movies, Play movies` by default. Sign a CLI config of its own in with it, without printing it:
  `$S browser text --page owner --role status --name "Your new key" | tr -d '\n' | $S cli --as probe -- auth login --server http://localhost:<port>/convex --api-key`.
  `$S cli --as probe -- auth sessions current` shows `"kind": "apiKey"` and the two scopes,
  `$S cli --as probe -- movies titles list` lists the titles, and
  `$S cli --as probe -- music albums list` exits 4 with `This session lacks the music:read scope`.
  Click `Done`, then `--role button --name "Revoke verify probe"` and the note's `--role button
  --name Revoke --exact`: the page reads `No API keys.`, and the probe's next command exits 3.
- **Connect an agent.** Open `/agents`, or click `Connect an agent` on `/api-keys`. The group
  `Agent` holds `Claude Code`, `Codex`, `Executor`, and `Other`, and `Runs on` holds `This
  computer` and `Home or tailnet`. On `This computer` the region `Setup prompt` holds a prompt to paste
  into the agent (`Copy setup prompt`), and the collapsed disclosure `Manual setup` holds the lines
  behind it (click `--text "Manual setup"` to expand it). On `Home or tailnet` the
  region `Connect with OAuth` holds the `OAuth command` (Claude Code, Codex) or `MCP URL`
  (Executor Local, Other) for a browser sign-in, and the collapsed disclosure `Use an API key instead`
  holds the key form and lines (click `--text "Use an API key instead"` to expand it). For
  `Executor`, `Runs on` holds `Executor Local`, which signs in the same way, and `Executor Cloud`,
  whose setup prompt needs a public address: without one the page reads
  `Executor Cloud needs a public MCP address.`, and with one it shows a single `API key` copy field
  (placing `<guest address>/mcp` inside `Setup prompt`). Each line of the
  list `Setup` is a status named by its label: read one with `$S browser text --page owner --role
  status --name Add` (or `Sign in`, `Run` for `Other` on `This computer`, `Key`, `URL`, `Header`).
  On `Home or tailnet` the region `Create key` makes the key, and the lines hold it in place of
  `mk_your_key` until `Done` or a reload. Run a line only against a throwaway agent home, as
  `env CLAUDE_CONFIG_DIR=<temp> bash -c "$line"` or `env CODEX_HOME=<temp> bash -c "$line"`: in
  zsh a prefix assignment on `eval` does not reach the child, and the line then edits the real
  `~/.claude.json`. A key with only `Browse music` gives no `movies_` tools and only the read
  `music_` tools. For a screenshot, read every line first, then hide the secret in the page, and
  open `/agents` again before the next key: a secret hidden in the DOM corrupts the lines React
  renders next.
- **Approve an agent's sign-in.** An MCP client with `http://localhost:<port>/mcp` and no key opens this
  page by itself. Stand in for one with `curl`: register it with `curl -s -X POST
  http://localhost:<port>/api/oauth/register -H 'content-type: application/json' -d
  '{"client_name":"Verify probe","redirect_uris":["http://localhost:<port>/home"]}'`, then open
  `$S browser open --page owner "/api/oauth/authorize?response_type=code&client_id=<client_id>&redirect_uri=http://localhost:<port>/home&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&code_challenge_method=S256&scope=mcp&state=s1&resource=http://localhost:<port>/mcp"`
  (the challenge is the example of RFC 7636, whose verifier is
  `dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk`). The page `Approve MCP access` reads `Verify probe wants
  MCP access as lucia.` with the `Callback` and `Destination`, `Browse movies` and `Play movies` checked
  under `Tool permissions`, and `Expires after`. `Approve` returns to the callback with a `code`, and
  `Deny` with an error. Trade the code at `/api/oauth/token` (`grant_type=authorization_code`, `code`,
  `client_id`, `redirect_uri`, `code_verifier`, `resource`) without printing the answer, and `/api-keys`
  lists `Verify probe` marked `OAuth`. `Revoke Verify probe`, confirmed in its note, ends it: `/mcp`
  answers its token `unauthenticated`.
- **Approve a device.** Start a sign-in that waits for its code: `$S cli --as codeprobe -- auth
  login --server http://localhost:<port>/convex`, in the background with its output in a file. Its
  first line is `{"event":"device_code","userCode":"XXXX-XXXX",…}`. On Sam's page open `/device`,
  click `--role textbox --name "Code from your device"`, and `type --value` the code without its
  dash: the page moves on by itself to `Lar CLI on <host> wants to sign in as sam.` with what it
  `Can` do. Click `--role button --name Approve`: the page reads `Lar CLI on <host> is signed
  in.`, the command exits 0 with `"kind": "deviceCode"`, and `$S cli --as codeprobe -- movies
  titles list` lists Sam's two titles.
- **Devices.** On Sam's page open `/devices`: the list `Signed-in devices` holds `Lar CLI on
  <host>` beside his browsers. Click `--role button --name "Sign out Lar CLI on <host>"`, then
  the note's `--in note --role button --name "Sign out" --exact`. The row goes, and the probe's
  next command exits 3 with `ended this session`.
- **Add a device.** On Sam's page open `/devices` and click `--role button --name "Add a device"`:
  the page shows `Sign-in link` with a copy field and the image `Sign-in link as a QR code`. Read
  the link with `$S browser text --page sam-acct --label "Sign-in link" --exact`, open it on a new
  page, `$S browser open --page sam-phone --app account --device "iPhone 15" <path after the
  origin>`: it reads `Sign in as sam.` with `works once · expires <time>`, and on an iPhone the
  links `Open in Movies` and `Open in Music`. Clicking `--role button --name "Sign in as sam"`
  lands on `Hi, sam.`, and Sam's `/devices` lists the phone.
- **Sign-in link for someone.** As Lucía open `/admin`, click `--role button --name "Manage sam"`,
  then `--role button --name "Make a sign-in link"`: the same `Sign-in link` and QR code show, and
  the link signs Sam in as above. Opened on a page signed in as someone else, it first reads
  `Sign in as sam?` and `This signs <them> out of this browser.`
- **Sign in with a phone.** On a signed-out page open `/` and click `--role button --name "Sign in
  with a phone"`: the page shows the image `Code to scan with your phone`, the button
  `Copy code XXXX-XXXX`, `Expires in <m>:<ss>`, and the region `Manual approval` with the button
  `Copy approval link` (`localhost:<port>/device`). On Sam's page open
  `/device?code=<code>` and click Approve: the first page lands on `Hi, sam.` within five seconds.
  Deny instead, and it reads `Sign-in denied.` with `Get a new code`.
- **Suspend and reactivate.** Use a person of your own: `$S browser create-account --page owner
  --username verify-lee`. Open `/admin`, click `--role button --name "Manage verify-lee"`, `Suspend
  account`, then `--role button --name Suspend --exact`. The row reads `Member · Suspended`,
  `$S cli -- admin users list` shows `"status": "suspended"`, a page of theirs goes back to the sign-in
  page, and signing in again reads `This account is suspended. Ask an admin to reactivate it.` (the CLI
  exits 4 with it). `Reactivate account`, then `Reactivate`, lets them sign in with the same password;
  their earlier sessions and links stay ended. An admin who isn't the owner sees `Only the server owner
  can suspend, reactivate, or delete an admin.` for another admin.
- **Delete an account.** In the same panel click `Delete account`. The text says what goes and what
  stays, and `Delete permanently` stays disabled until `fill --label "Type verify-lee to confirm" --value
  verify-lee` matches exactly. Click it: the person leaves the list `People`, and their sign-in reads
  `Wrong username or password.` There is no undo.
- **Kid limits.** Open `/admin`, click `--role button --name "Manage kids"`, run
  `$S browser select --page owner --label "Highest movie age" --value "13 · PG-13"`, and click
  `--role button --name "Save limits"`: a toast reads `Limits saved`, and
  `$S cli --as kids -- movies titles list` lists 7 titles in place of 3. Set `7 · PG` and save to
  put the seed's limit back.
- **Group.** Open `/admin/groups`, `fill --label "New group" --value "Film club"`, and click
  `--role button --name Create --exact`. Click `--role button --name "Manage Film club"`,
  `select --label "Add someone" --value sam`, and `--role button --name Add --exact`: the list
  `Members of Film club` holds `sam`, and `$S cli -- admin groups list` lists the group.
- **Share a library.** Open `/admin/libraries` and click `--in list=Libraries --role link --name
  Movies --exact`. The page reads `Movies · 7 items · Manages`, with the regions `Name`,
  `Folders` (`/media/library/Movies`), `Shared with`, and `Remove`. Run
  `$S browser select --page owner --label "Share with" --value "Film club (group)"` and click
  `--in region="Shared with" --role button --name Share --exact`:
  `$S cli --as sam -- movies titles list` lists all 9 titles in place of 2. Back on
  `/admin/groups`, `Manage Film club`, `Remove group`, and the note's `--role button --name Remove
  --exact` leave `No groups yet.` and Sam with 2 titles again.
- **Jobs.** Open `/admin/jobs`: the list `Jobs` and the group `Show` with `All` and `Failed · 0`.
  Clicking `Failed` reads `No failed jobs.`, and `$S cli -- admin jobs list` lists each job's
  `kind`, `status`, and `message`.
- **Shared device.** Open `/admin/devices`: each row reads `<device> Personal` with `Make shared`
  and `Remove`. [People and access](./people-and-access.md) makes one shared and opens its picker.
- **Guests.** Open `/admin/guests`: under `Guest links` the switch `Allow guest links`, under
  `Agents` the switch `Allow agents from the internet`, and under `Everyone's links` the line
  `Nobody has made a guest link.` On a default side (no `LAR_GUEST_URL`), both switches are
  disabled with `Set LAR_GUEST_URL to allow guest links.` and
  `Set LAR_GUEST_URL to allow agents from the internet.` On a side started with
  `$S up --guest-door`, `Guest address` shows the read-only address `http://guest.localhost:<port>` and
  both switches can be toggled and saved. Saved on, `Agents` shows `<guest address>/mcp`, and the
  key form on `/api-keys` and `/agents` gains the switch `From the internet`, off. A key made on
  `/agents` (`Home or tailnet`, `Use an API key instead`) with it on is made, then switched, and
  adds the line `Internet URL`, `<guest address>/mcp`, for `Executor Local` and `Other` (`Executor
  Cloud` puts it in `Setup prompt`); when the switch fails, the key shows
  `Works only at home: switching it to the internet failed.` and no Internet URL. Turning the
  setting off reads `New requests are refused, and every key's switch goes off.` before Save;
  after Save, each key's row switch is hidden on `/api-keys` until the admin setting is turned on
  again, when it reappears switched off.
- **Server.** Open `/admin/server`: `localhost:<port> · media service running`, `Hardware
  transcoding`, `Check for updates`, and the terms `Playing now`, `Media service`, and `Database`,
  each with the side's address and version, then `Server address` with the image
  `Server address as a QR code` and a copy field holding `http://localhost:<port>`.
- **Backups.** Open `/admin/backups` and click `--role button --name "Back up now"`. Within a few
  seconds the region `Backups` reads `1 kept` and lists a `Manual` backup named
  `media-manual-<time>.zip` with a button showing `Restore…` (accessible name `Restore <time>`, so
  match `--role button --name Restore`), and `$S cli -- admin backups list` shows its `fileName`
  and `sizeBytes`.
- **Proof.** `$S browser screenshot --page owner --path captures/verify/<run>/after/admin/<page>.png`
  on each page, with the CLI's output beside it. Never capture `Key created`, a device code, or an
  invite link: before a screenshot of an invite or sign-in link, blur its copy field and QR code
  with `eval --js` setting `style.filter = "blur(8px)"` on `output[aria-label$=" link"]` and
  `svg[aria-label$=" link as a QR code"]`.

## Gotchas

- `--in main` on an account page holds the `Settings` navigation too. Scope to a region or a list,
  such as `--in region="Shared with"` or `--in list=Jobs`, to read one part.
- A confirmation is a note inside the row, not a dialog: click the row's button, then the same
  name `--in note`.
- The code field is eight boxes. Click the first, `Code from your device`, before you type;
  `Continue` stays disabled until all eight hold a character, and the page moves on without it.
- `select --value` takes the option's label, such as `13 · PG-13` or `Film club (group)`.
- Changing Lucía's name changes every region and heading named for her, such as `Continue watching
  for lucia`. Use another person for the name step.
- A sign-in of its own, `$S cli --as <name> -- auth login`, keeps its config in the side's state
  folder until `down`. Sign it out or revoke its key when the step ends.
- Never suspend or delete a seeded person: later recipes sign in as them.
- An OAuth address and an access token are secrets like a key. Never print one or capture the callback.
- Guest links, restoring a backup, removing a library, and handing over ownership change the side
  for every later recipe. Run them last, or on a side of their own.
