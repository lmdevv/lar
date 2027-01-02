# Fix match

An owner, or anyone who manages a library, corrects what a file was matched to: they look the
title up, pick the right film or show, or type its name, year, and TMDB ID by hand, and can ask
for its details again. The movies app's own Libraries pages list each library's files with what
they matched, and the CLI's `movies metadata` group edits, matches, and refreshes a title.

## Sub-features

- `match-files` lists a library's files with their quality, size, and `Matched`, `Unmatched`, or
  `Missing`.
- `match-edit` changes a title's name, year, or other fields by hand, and clears a change to bring
  the scanned value back.
- `match-search` looks a title up on TMDB and applies the chosen match, with the server's built-in
  TMDB key unless `TMDB_API_KEY` replaces it. `TMDB=off` turns it off.
- `match-refresh` queues a metadata lookup for a title.
- `match-access` refuses a person without edit access to the library.

## How to get to it (user POV)

- Movies web: the command menu's `Libraries`, or `/admin/libraries`, then a library (with
  `Filter by title or filename` and `Show` radios). An `Unmatched` file has a `Fix match` link,
  and any matched or manual row's title link opens the same `/admin/libraries/<library>/match/<title>`
  page (which also offers `Refresh` when a TMDB ID is set).
- `Manage in account` on those pages (owner/admin only) opens the account client, which owns a
  library's name, folders, sharing, and removal.
- Terminal: `lar movies metadata edit|match|refresh`, `lar movies files list|summary`, and
  `lar call media.metadata.searchCandidates`.
- iOS movies app: You, `Owner Settings` (owner/admin only), `Libraries`, a library,
  `Unmatched Files`, then a file (TMDB search and `Use This Match`).

## Driving it with verify-media

Preconditions:

- `$S doctor` passes, and the side holds the demo library and the seed. The demo's
  `[movies] Feature Test` is unmatched, with four files; the other titles are matched.

- **Files.** Run `$S browser open /admin/libraries` and
  `$S browser click --in table=Libraries --role link --name Movies --exact`. The heading `Movies`
  reads `/media/library/Movies · 7 titles`, the radios `Show` read `All`, `Missing 0`, and
  `Unmatched 1`, and the table `Files` has a row per file, such as `Sintel (2010) Sintel
  (2010).mkv 720p · H.264 1.2 GB Matched`. `$S browser click --role radio --name Unmatched` keeps
  the Feature Test's four files, each `Unmatched best guess · [movies] Feature Test (2010)` with
  a `Fix match` link.
- **Open.** `$S browser click --in table=Files --role link --name "Fix match" --nth 0`. The heading
  `Fix match` reads `Film · … · 4 versions`, and the region `Matched to now` reads `No match`. The
  search starts with the title's name and reads `No matches on TMDB.` `$S browser url` ends in the
  title's id.
- **Edit by hand.** Run `$S browser fill --label Title --value "Match probe"` and
  `$S browser click --role button --name "Apply match" --exact`. The page goes back to the
  library with the toast `Saved Match probe`; `$S cli -- movies titles get --title-id <id>` prints
  `"name": "Match probe"`, and `/title/<id>` is headed `MATCH PROBE`.
- **Put it back.** Clear the hand-edited name *before* running the TMDB rematch (rematching keeps
  existing overrides): `$S cli -- movies metadata edit --title-id <id> --clear name` prints `null`,
  and the name reads `[movies] Feature Test` again. With flags,
  `--title-id <id> --set '{"overview":"Probe"}'` sets a field and `--clear overview` clears it
  (`--set` is optional when clearing).
- **Refresh.** `$S cli -- movies metadata refresh --title-id <id>` prints a `jobId`, and
  `$S cli -- admin jobs list` then shows that `movies.metadata` job `succeeded`.
- **Access.** `$S cli --as aiko -- movies metadata edit --title-id <id> --clear overview` exits 4
  with `This needs edit access, and you have view`. As Mateo, who manages the library, the same
  command prints `null`.
- **Search (run last).** Reopen the Feature Test's `Fix match` link, then run
  `$S browser fill --label "Search TMDB" --value Sintel`: the radio group `Matches` lists
  `Sintel (2010)` with its overview and TMDB ID `45745`. Clicking that radio fills the hand-edit
  fields with `Sintel`, `2010`, and `45745`; `Apply match` toasts `Matching Sintel…` and goes back
  to the library with `Unmatched 0`, and the four files read `Matched by hand` under
  `Sintel (2010) · <version>` once the metadata job finishes. Run this last: the Feature Test is
  no longer unmatched afterwards.
- **Proof.** `$S browser screenshot --path captures/verify/<run>/after/fix-match/fix-match.png` on
  the Fix match page, and the title's page after the edit.

## Gotchas

- A side reaches TMDB with the built-in key, so search and refresh need the internet. With
  `TMDB=off` in a Compose override, the search status reads `TMDB search isn’t available on this
  server` and `Edit the title, year, or TMDB ID by hand below.`, and a refresh job fails with
  `Metadata provider unavailable: tmdb (disabled)`.
- The `Fix match` link shows only on unmatched files (matched rows open the same page from their
  title link; missing files have no link), and each of a title's files has its own link. Use `--nth 0`.
- The page has two `Year` fields, the search's and the hand edit's. Pick one with `--nth`.
- A title without logo artwork uppercases its `<h1>` only when the name is 12 characters or fewer
  (`MATCH PROBE` is 11); longer names keep their case and titles with logos render an image.
