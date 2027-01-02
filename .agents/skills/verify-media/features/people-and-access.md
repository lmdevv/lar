# People and access

Each person sees only what their access allows. Every person, a kid too, is a core user who signs
in once at `/`, and `/movies` and `/music` open with that session; a kid's limits hide titles above
their age rating (and explicit music), and a library shows only to the people it's shared with. To
everyone else a hidden title doesn't exist.

## Sub-features

- `one-sign-in` opens `/movies` and `/music` signed in after one sign-in at `/`.
- `kid-user` limits the kid user to titles rated PG and below (plus optional library allow-lists
  and `Hide explicit music`).
- `access-shared` hides a library from a member it isn't shared with.
- `access-cli` applies the same limits to each person's CLI.
- `shared-device` shows the picker `Who's here?` at `/` on a device an admin made shared, with a
  tile for each person listed on shared devices, tile locks at `/tile/<userId>`, and `Ask an adult`
  when a kid holds the device.

## How to get to it (user POV)

- Sign in at `/`, then open `/movies` or `/music`. Signed-out `/movies` or `/music` sends the
  browser to `/`. In the account client's Admin, Users (`/admin`), a member's `Manage <username>`
  panel holds `Kid limits` (members only) and, for restricted members, `Shared devices`
  (`List on shared devices` / `Take off shared devices`); adults list or unlist themselves in
  `/settings` (`Shared devices`: `Show me` / `Take me off`). A library's page, from Admin,
  Libraries, holds its `Shared with`. [Account and admin](./account-and-admin.md) drives both.
- A shared device, made so in Admin, Devices: `/` shows `Who's here?` with the tiles; locked adult
  tiles open `/tile/<userId>` to unlock via password, 4–7 digit unlock code, or another device.
- Terminal: `lar movies titles list`, `lar movies titles get --title-id <id>`,
  `lar auth sessions current`, and for admins `lar admin restrictions set`.

## Driving it with verify-media

Preconditions:

- `$S doctor` passes, and the side holds the seed.

- **One sign-in.** Run `$S browser sign-in --page aiko --username aiko`. It signs in at `/` and
  opens `/movies`, which shows Home with the region `Continue watching for aiko` and no sign-in
  page. `$S browser open --page aiko /search` stays signed in.
- **Kid.** Run `$S browser sign-in --page kid --username kids`. Home's rows hold only
  `Big Buck Bunny`, `Cosmos Laundromat: First Cycle`, and `Caminandes`.
- **Not shared.** Run `$S browser sign-in --page sam --username sam`. Home's rows hold only
  `Pioneer One` and `Caminandes`. Opening Sintel's page (its id from
  `$S cli -- movies titles search --query sintel`) at `/title/<id>` reads `This title isn't here`.
- **CLI, per person.** `$S cli --as sam -- movies titles list` lists `Caminandes` and
  `Pioneer One` in its `page`. `$S cli --as sam -- movies titles get --title-id <sintel-id>` exits
  5 (`not_found`, `No such title`).
  `$S cli --as kids -- movies titles list` lists the kid's three titles, and `--as aiko` and
  `--as mateo` list all 9. `$S cli --as mateo -- auth sessions current` shows `"role": "admin"`.
- **Shared device.** First sign in Lucía's account page (`--page owner`), then sign in a page the
  list can tell apart,
  `$S browser sign-in --app account --page family-tv --device "iPad Pro 11"`, which the account
  client names `Safari on iPad`. Because `list=Devices` sorts newest first, `Safari on iPad` is
  row 0 (`--in list=Devices --role button --name "Make shared" --nth 0`). On `--page owner` open
  `/admin/devices`, click `Make shared` (`--nth 0`), then `Make shared` again in the note that
  reads `Everyone on Safari on iPad is signed out.` (`--in note`). The row reads `Safari on iPad
  Shared`. `$S browser open --page family-tv /` then shows the heading `Who's here?` and the
  button `kids, kid`; clicking it opens `/home` as `Hi, kids.` (with `Switch person` instead of
  `Settings`/`Admin`), and `/movies` on that page is the kid's. `Make personal`, confirmed the
  same way, puts the device back.
- **Proof.** Screenshot each person's Home with
  `$S browser screenshot --page sam --path captures/verify/<run>/after/access/sam-home.png`, and
  save the CLI lists' output beside them.

## Gotchas

- A core library is private to whoever made it until it's shared, admins included. Mateo sees
  both libraries because the seed shares them with him. Use Sam to show a library that isn't
  shared.
- Each page is its own browser, so its sign-in is its own: signing out in `/movies` signs out
  that page's `/` too, and no other page.
- The seed lists only `kids` on shared devices, so the picker holds one tile.
- Every page a run signs in is a device, and most are named `Chrome on Linux`, so Admin, Devices
  can't tell them apart. Give the page you mean a device of its own, sign it in after `--page
  owner` so it sits at `--nth 0`, and remember `--role button --name "Make shared"` counts only
  personal rows (shared rows swap to `Make personal`).
- Unrated titles are hidden from a limited person. The seed rated the demo films; the Feature
  Test stays `NR`, so the kid never sees it.
