# 0032. Keep each person's photos in a private vault, beside read-only photo libraries

- Status: Accepted, 2026-12-25. Amends ADR 0002, which had no writable storage.
- Decision: The owner's request for Lar Photos

## Context

People in a household want their photos and home videos in Lar: put there from a browser or the
CLI, and read from photo folders that already exist. Photos differ from movies and music in three
ways. They are private by default, even from an admin. Most of them come from a person, not from a
folder an admin mounted, so Lar has to keep the originals. And a family TV must not open them.

ADR 0002 left a light seam for later products and ruled out writable storage, because no product
needed it. This one does.

The work lands in parts. The backend is built: the tables, the vault, the timeline, and the
commands on photos. Parts marked **not built** below are decided here and come later: reading files
and making pictures, scanning photo folders, uploads, the trash's purge, the web client, and albums.

## Decision

### A photo has one place

A photo's place owns it and decides who sees it.

- **A vault** (`photoVaults`) is one person's own photos, at most one a person. It is a resource
  type of its own. Its owner holds `manage`, and its `shares` are all empty, so the sharing commands
  do not take one: they answer alike whether a vault exists or not, and give nobody a grant on it.
  Opening its photos takes being its owner as well as the grant. An admin and the server's owner see
  neither the vault nor that it exists (ADR 0005). It is not a library: libraries are made by admins,
  show in their lists, and pass to the server's owner when their only manager's account is deleted. A
  vault never passes to anyone. It is deleted with its owner's account.
- **A library** of kind `photos` is an ordinary library over read-only folders, with the grants,
  folder claims, and scans every library has (ADR 0024). Lar never writes to its folders, so its
  photos cannot be archived or put in the trash. Nothing scans one yet, so no client or command
  offers to create one.

A kid's allowed-libraries list applies to photo libraries. A kid's own vault is theirs. No rating
applies to a photo.

### Access is decided on each photo, each time

Photos have no grants of their own. `photos/access.ts` decides each one through `can()` at its
place's level, with the scopes `photos:read`, `photos:play`, and `photos:edit`. A photo the caller
may not see answers `not_found`, as one that is gone does.

Pictures get the same check when their bytes are served (**not built**). Album artwork's shareable
ticket (ADR 0011) can outlive access by up to 14 days, which is fine for a record sleeve and not for
a photo. So a photo's picture needs two things. A personal pass lives up to 6 hours and ends with
the session. A seal, given with each read of the photo, names one photo, version, and size, so a
copied link to a thumbnail opens only that thumbnail. The server checks both, then asks Convex
whether that person may see that photo now. Answers are `private, no-cache`: the browser keeps the
bytes and asks before each use, so signing out and unsharing work at once.

**Shared devices hold no photos scope.** An adult's tile opens without a code unless a lock applies
(ADR 0006), so a family TV would open everyone's vault. A tile session holds its person's movies and
music scopes only. Photos need a session of the person's own. Group sessions, remote control, share
links, and guests play movies and music, and never photos. `playableDomains` in the command list
names those two, so a list of domains that can play cannot take photos in by accident.

### Tables

- `photos`: one row for each photo, whatever its place. `takenAt` is the wall-clock time where it
  was taken, stored as if it were UTC, so a holiday photo files under the day its people lived. The
  writer holds it between 1900 and tomorrow, since a camera with a dead clock writes any date.
- `photoMonths`: how many photos each month of a place's shelf holds, so a client can draw a scroll
  bar over the whole timeline without reading it.
- `photoFavorites`: each person's favorites, with the photo's date copied for their order. Only a
  `ready` photo becomes one. When a photo's date changes, the copies follow in batches.
- `photoVaults`: whose vault it is. The bytes it holds are a sharded counter (ADR 0013), not a
  field, so an upload does not rewrite the row every access check reads.

A photo's life is a union by place and shelf, not loose flags. A vault's photo is on the
`timeline`, in the `archive`, or in the `trash`; a library's is on the `timeline`, or `missing` while
its file is gone. Either is `purging` at its end: no read shows it while the rows that point at it
are deleted in batches. The archive and the trash each carry the time that put it there, and a
photo trashed out of the archive remembers that, so a restore puts it back.

Every photo on a shelf is listed and counted, whether the server has read its file (`ready`), has
not yet (`processing`), or could not (`failed`), so the counts match the list.

### One writer

`movePhotos` in `photos/write.ts` is the only code that writes a photo. It takes each photo as it
was and as it will be, and moves the months' counts, the vault's bytes, and what a library's item
count must move by, in one transaction. It refuses a photo that changed since it was read, which
would count it twice. The `media/photos-writer` lint rule keeps every other module from writing
these tables, as the movies and music rules do. A property test replays random moves and compares
every count with the rows.

It refuses to add a photo, or to write one again, where nothing holds it now: a vault or library
that is gone, or a path in no folder of the library. The purge of a dropped folder walks the library
once, and this keeps its photos from moving behind it. It also refuses a vault for a person whose
account is gone. Each is a `GoneError` that says which, since a deletion can overtake an upload or a
scan.

### Reading the timeline

- `photos.timeline.months` adds up each place's month rows. `photos.timeline.page` merges the
  person's places by date and tie, on the contract music's lists have. Both share one merge,
  `core/lib/merged.ts`.
- Both read at most 16 places, the person's vault included. A place has at most about 1,530 months,
  so 16 read under 25,000 rows, within Convex's 32,000 documents a call. A person who sees more
  names one place.
- Convex's SQLite walks every photo between the cursor and the end of the range, whatever the page
  takes. On the dev stack a page of 200 photos took about 500 ms in a vault of 20,000 and 40 ms
  when it named one month, at any size. Clients page a month at a time, which the counts make
  possible.

### Changing photos

Commands on a selection take 1 to 200 different photos and change all of them or none, as the movies
curation commands do. Doing one again changes nothing. There is no command that starts an upload:
uploads start at the server, which alone knows how much disk is left.

### Service state in `PHOTOS_DIR` (not built)

Lar keeps uploaded originals and the pictures it makes in `PHOTOS_DIR`, `DATA_DIR/photos` unless
set. That is the server's own state, not a media mount. The rule that Lar never writes to a media
mount stands.

**Lar's nightly backup covers Convex only. The originals in `PHOTOS_DIR` need a backup of their
own.** Restoring a Convex backup brings the trash back as it was then, so a photo rescued since is
in the trash again. Check the trash after a restore.

- A picture made from a photo carries no metadata but its colour profile: no place, camera, date, or
  comment.
- A browser cannot play every phone's video, so each video also gets a web copy, `play.mp4`: the
  original's own streams when they are H.264 and AAC, else a 1080p H.264 encode inside the server's
  one encoder limit (ADR 0014).

### Albums lend photos (not built)

An album is shared as a playlist is. It lends a photo only while that photo is in the vault of the
person who added it, and only while that person's account is active, they still own or may edit the
album, and the photo is not in the trash or being deleted. A library's photo in an album still needs
the viewer's own access to the library, so nobody can pass on a photo they only see. Someone who
sees a photo only through an album gets neither its position nor its other albums, and never the
original.

### Deleting

Deleting an account deletes the vault it owns, on every shelf, with the vault's counts, bytes,
favorites, and grants, in batches (`core/accounts/deletion.ts`). It never looks for someone to take a
vault over, whatever grants the vault has, and a grant on someone else's vault goes alone. The count
of deleted rows that admins read leaves out everything of photos, so it does not say how many a
person had, nor whether they had a vault. How long the cleanup took still grows with the vault.
Removing a photo library deletes its photos through the purge every library has.

Both purges find their photos through the month counts (`photos/walk.ts`), one index range a month
and as many months as fill a batch. One range over the whole place would cost its photos squared.
Deleting the files behind them comes with uploads (**not built**).

## Consequences

- `photos` is a content domain: a library kind, the scopes `photos:*`, a command group, a job kind
  `photos.scan`, and a worker pool. An API key or an agent reaches photos only when given one of those
  scopes.
- An admin who needs to know what fills the disk sees no one's vault size through a command.
- A person's favorites keep rows for photos no longer shared with them. Lists leave those out, and
  they return when the photo is shared again.

## Alternatives rejected

- A vault as a private library. An admin would make it, see it in their lists, and get it when the
  owner's account is deleted.
- Letting a shared device open a vault behind a code. Adult tiles open freely by default, and a
  person would have to know to add a lock.
- Counting months by reading photos. A vault of 32,000 photos would fail the call.
- One boolean each for archived, trashed, and deleting. A row could then be all three, and each read
  would have to say which wins.

## Edge cases settled

- A photo with a date before 1900 or after tomorrow files at that end, so one bad clock adds no
  month past it.
- A photo in the trash cannot be archived. It is restored first.
- Two photos taken at the same moment keep one order on every page, by a tie that never changes.
- A photo that arrives inside a page already loaded shows on that page, and none is skipped or shown
  twice.
