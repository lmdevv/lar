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

The work lands in parts. Built: the tables, the vault, the timeline, the commands on photos, the
scan of photo folders, reading files into dates, previews, and web copies, serving them, uploads into
a vault, deleting a vault's files, and albums with their commands. Parts marked **not built** below
are decided here and come later: the trash's purge and the web client.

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
  photos cannot be archived or put in the trash.

A kid's allowed-libraries list applies to photo libraries. A kid's own vault is theirs. No rating
applies to a photo.

### Access is decided on each photo, each time

Photos have no grants of their own. `photos/access.ts` decides each one through `can()` at its
place's level, and `photos/lending.ts` decides what an album lends (below). A photo the caller may
not see answers `not_found`, as one that is gone does.

- `photos:read` views and downloads: every list, and every file, originals too.
- `photos:play` only marks favorites. It opens no file, though in the other domains `play` does.
- `photos:edit` archives, trashes, and restores, and makes and changes albums.

Pictures get the same check when their bytes are served. Album artwork's shareable ticket (ADR 0011)
can outlive access by up to 14 days, which is fine for a record sleeve and not for a photo. So a
photo's address, `/photos/image/<photo>/<version>/<rendition>/<seal>?ticket=<pass>`, carries two
things:

- **The pass** is a personal ticket (ADR 0011) with the purpose `image` for the resource `photos`,
  whose id is the person's own. `photos.images.pass` gives it to a session with `photos:read`. It
  lasts up to 6 hours and ends with the session.
- **The seal** comes with each read of the photo, one for each rendition: a list gives those of the
  pictures it shows, `thumb` and `preview`, and `photos.assets.get` also `play`, for a video whose
  copy is made, and `original`, while the file is in its place. It is an HMAC over the session,
  photo, version, and rendition, so a copied link to a thumbnail opens only that thumbnail, and the
  pass and the seals must come from one session. Its key derives from `LAR_TICKET_KEYS`, as sign-in
  passes' does, which both sides hold, so there is no second secret and it rotates with the
  tickets. An original of a photo with no version has the version `0` in its address.

A photo seen in an album has `&album=<album>` after the ticket. Nothing signs it, since it grants
nothing: it says which album to ask about, and Convex decides whether that one lends the photo.

The server checks both, then asks Convex whether that person may see that photo now
(`photos/images:visible`). It joins what a session asks within a few milliseconds, or while that
session's earlier queries run, into queries of at most 100 files. Each session has at most two at
once, and waits for no other's. A query nobody waits for stops, and one the core has not answered in
5 seconds fails.

Answers are `private, no-cache` with a strong ETag: the browser keeps the bytes and asks before it
loads them again, so once someone signs out, or a photo is no longer shared, the server sends nothing
more. What a browser already shows it can show again: Chromium's Back button draws a page as it was,
pictures and all, with no request. A browser keeps bytes by their whole address, so a session's pass
is the same text for 3 hours, and a new one has 3 hours left, or what the session has when that is
less.

- A range of `play` answers at most 8 MiB, so a video is checked again as it plays. A range of any
  other file answers all it asks for, since a download that resumes takes a short answer for the end.
  Every answer is checked when it starts, and stops on its way when the session ends.
- No range goes on without a pass that is still good, unlike a stream of ADR 0011, which continues on
  its admission. So a video that plays, or waits paused, past its pass's end needs a fresh one: the
  client asks for a new pass and goes on from the same place at the new address.
- A bad pass answers 401, before the photo is looked at. Every other refusal is one and the same 404:
  a photo that is gone, someone else's, or of another version, a file that is not on the disk, and a
  wrong seal.
- An original is served as what its name says, never as what it looks like, as an attachment, with a
  policy that lets it run nothing. Its bytes come from the file that `openOriginal` opened and checked,
  as the jobs' do (below), which stays open until the answer is sent.
- No log or trace says which photo a request was for, by its name, path, ID, or seal, because an admin
  reads them. The image's Caddy serves a photo's file only at an address that begins `/photos/image/`,
  spelled so and under no other prefix, and its log hides all that comes after that.
- The guest address serves no photo.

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
- `photoAlbums`: whose album it is, in a row that never changes. `photoAlbumDetails`: its name, how
  many entries it has, when it last changed, and the latest date a photo in it had. Every read of
  an album's photos depends on the first and none on the second, so a new name or one more photo does
  not make the open pages of the album read again. `photoAlbumItems`: one entry for each photo in an
  album, with who added it and the photo's date, which follows as a favorite's does.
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

### Filling a vault

A client sends a file to the server's own routes in chunks (`@lar-media/contracts/photo-uploads`
says how; the SDK's `PhotoUploads.upload` and `lar photos upload` do it). The server holds the bytes
and says how many there are. The core says whose an upload is, what the vault has, and what becomes of
it (`photos/uploads.ts`).

- **Start, chunks, end.** `POST /api/photos/uploads` with the file's name, size, date, and SHA-256
  answers that the vault has it, or an upload and the offset to go on from. Each `PATCH` adds at most
  8 MiB at its `Upload-Offset`. The last one finishes the upload and answers its photo. A chunk
  without bytes answers how far the upload is, and finishes one that has them all, so a client needs
  no other call after a dropped connection. The answer is kept for seven days, so asking again gives
  the same one.
- **An offset is a promise.** Bytes wait in `incoming/<upload>.part`, and the server answers their
  number only once they are flushed to the disk. A chunk that starts anywhere else is refused with the
  right offset, so a chunk sent twice counts once. What came of a chunk that was cut off is kept.
- **One request at a time** writes or finishes an upload; another gets 423 and asks again. Decisions
  about room and about which photo a hash has are made one at a time in the whole server, which is the
  only one (ADR 0014). Someone else who names the upload gets 404 whatever is going on with it, and
  cannot hold its person up.
- **The original is in place before the photo exists.** The server hashes the bytes, renames them to
  `originals/<vault>/<upload>.<ext>`, flushes the folders, and only then tells the core, which adds
  the photo and queues its reading in one transaction. A server that dies in between leaves an open
  upload whose next chunk, or whose expiry, finishes it. An original that is there with all of its
  bytes is never written over, and one cut short is replaced. A rename needs both folders on one
  disk and in one mount, so an upload is refused (507) when they are not.
- **The core has the last word on which original is kept.** The server says which original it looked
  at and whether that was whole. When the photo has another by then, or is gone, the core writes
  nothing and names the one to look at. So a file is never answered as kept when its only bytes are
  those of a photo that is being deleted. The upload's own bytes go once the core has answered.
- **A vault has each file once.** The hash the server takes of what arrived decides. A client's own
  hash saves it the sending, joins it to an earlier unfinished upload of the same file, and has the
  server refuse other bytes. It may be left out, since a browser at a plain HTTP address cannot hash.
- **Sending a file again is the way back.** It takes the photo out of the trash. It has one that
  failed all its tries, or whose video copy did, read again. And when the original is gone from the
  disk or cut short, the new bytes take its place under the same photo.
- **Room is decided in one place.** What every unfinished upload is still to bring, and 2 GiB, must
  fit on the disk, or the upload does not start. A part that no unfinished upload has takes room and
  promises nothing. A chunk is refused too when the disk has filled up since; those that arrive
  together may go into the 2 GiB by a few chunks at most. The answer is 507. The 2 GiB are what photo
  jobs leave free as well, since the core's database shares the disk by default.
  A vault has at most 100 unfinished uploads.
- **An unfinished upload waits one day** from its last use, its room promised to it meanwhile. Then
  `photos.sweep` finishes it if all its bytes are there, and otherwise deletes them. One it can do
  neither with stays, and holds none of the others up.
- **A client may give an upload up.** `DELETE /api/photos/uploads/<id>` frees its room and deletes its
  bytes at once, for the same person and scope as a chunk; bytes that a server which died had already
  put among the originals go with the next sweep. One that is done answers its photo, which stays.
  `lar photos upload` does so for a file that changed while it was sent, and not when it is stopped,
  since running it again goes on.
- **Photos are worked on only in the server's own folder.** An empty mount point reads as a folder
  whose originals are all lost: files sent again would "repair" photos there, and the sweep would
  then delete the originals on the disk that was not mounted. So the first use of `PHOTOS_DIR` puts a
  file with an ID there, `lar-photos-id`, and the core keeps the ID (`photos/disk.ts`). With the file
  missing or another in its place, uploads get 507, photos wait to be read without a try counted, and
  nothing is deleted. A disk may also go in the middle of the work, so the ID is looked at again
  right before the core hears of a photo, its pictures, or a deleted file. The server never marks a
  folder again by itself. An owner who starts with a new one says so on the host
  (`docs/operations.md`).
- **A client's file name is only ever shown.** Every path is made of the core's IDs and an ending from
  a fixed list. A name with a folder in it, or that is no photo's or video's, is refused.
- **Only the vault's owner uploads,** with `photos:edit`, at the household's address. The core checks
  the owner on each call and answers `not_found` for another person's upload. Shared devices and
  guests hold no photos scope, and the guest address has no upload route.
- **Logs name no file, no upload, and no vault.** A failure on the disk is logged by the system's
  error code alone, since its own message has the path. An upload's ID names its original on the
  disk, so the server's log and Caddy's hide all that comes after `/api/photos/uploads/`.
- **Who may upload can measure the free room,** by the size that is refused, and so learn that
  somebody uploads and how much, but not who or what. A server that says when it is full tells that.
- **An agent over MCP cannot upload.** A tool's arguments are text the model writes. It has no way to
  read a file on the person's computer, and a tool that took a path or an address would have the
  server read its own disk or fetch for a stranger. An agent with a shell runs `lar photos upload`,
  with a key that holds `photos:edit`. Over MCP it still lists, archives, trashes, and restores.

### Filling a library

- `photos.scan` lists a library's folders as music's scan does (ADR 0024) and tells the core of the
  files that are new, changed, or gone. It opens only the ones
  Lar had no permission to read, to see whether it has now. It stops before it writes anything
  when a folder cannot be read, or is empty while the library knows photos in it, which is what an
  unmounted drive looks like. A file that is gone makes its photo `missing`, never deleted, and it
  comes back as it was when the file does. A file that was moved or renamed is a new photo, and its
  old one is `missing`.
- `photos.ingest` reads up to 32 photos, two jobs at once, and saves each as soon as it is read. Each
  attempt writes into a folder named by its job and attempt, `derived/<photo>/<version>`, that
  nothing names until the core takes it, and the core takes it only from the job that holds the
  photo. So a stale worker shows nothing, and no address ever changes what it shows.
- **An original is opened once.** A path in a library can lead to another file the next moment, such
  as a link to a vault's original. So `openOriginal` opens the file first and then checks what it
  opened: a regular file, really in the library's folder and `LIBRARY_ROOTS` and never in
  `PHOTOS_DIR`, with the size and time the scan saw. The tools get that open file, by its name under
  `/proc`, and never the path. The size and time are compared again once it is read.
- **No library overlaps `PHOTOS_DIR`.** A scan of any kind refuses a folder that is it, lies in it, or
  holds it, wherever links and mounts lead, a bind mount of `PHOTOS_DIR` alone or a disk mounted
  inside the library included: it would show people's vaults, or Lar's previews as new photos
  without end. The walk leaves `PHOTOS_DIR` out besides, and so do playback and the folder browser.
  `LIBRARY_ROOTS` may still hold it, as a root such as `/srv` does.
- **One file never holds back others.** A photo whose reading fails, whatever the error, is tried
  three times in all: again after ten minutes and after another hour, each in a job of its own. Then
  it is `failed`, until a scan finds its file changed and reads it again. A file that goes away and
  comes back as it was brings no new tries. One that failed keeps nothing of a file it showed before:
  neither its date, its camera, nor its place. The copy of a video is tried in the same way.
- **A file Lar has no permission to read uses no more tries, and is looked at by each scan.** Giving
  permission changes neither its size nor its time, so the photo is marked `denied`, and each scan
  tries to open the marked files, writes nothing of those it cannot, and has the others read. Such a
  photo is `failed`, unless its pictures are of the file as it still is: then it stays as it was, so
  a full scan while a disk's permissions are wrong costs no library its previews. The
  messages of the scan and of the reading job say how many there are, and the log says
  `permission-denied`. A video whose copy was denied is read again in the same way.
- **Only the photo being read uses up a try.** A fault of the server itself would fail every photo
  alike: a tool that cannot start, a folder that cannot be written, or a disk with less than 2 GiB to
  spare. The job then goes back as it was, and photo jobs wait ten minutes. A call to the core that
  fails costs no try either; the job is claimed again. The server deletes what it did not finish
  whenever it stops a reading or a copy itself, so an unfinished one that is there when a job begins
  again is what it died of, and counts as a try of that photo alone.
- **A video whose disk is away, or whose copy does not fit, loses no try.** The library's next scan
  that finds the file asks for its copy again. The hourly sweep asks for one there was no room for, so
  a video too large for the disk holds up no other.
- **A photo whose folder the library let go of is left alone.** `movePhotos` refuses it, so a job
  saves nothing for it, and the photos beside it go on. The purge deletes it.
- **A changed file ends the work on the old one.** The version before stays on show until the file is
  read, and a copy it has goes on playing. A copy still to be made is not made.
- `photos.sweep` deletes what nothing names any more: the version a reading replaced, the folder and
  the original of a photo that was deleted, and the files of an upload that came to nothing. The core
  lists those (`photoGarbage`) in the transaction that lets go of them, and the server deletes them ten
  minutes later or more, so a page that is open can finish. This list is the only way an original is
  deleted. The sweep skips a path that a photo or an open upload still names, which a restored backup
  can bring about. A job deletes at once only what no photo ever named, such as what a stopped attempt
  left.
  A cron also queues again, each hour, the photos and videos whose job is gone.
- **Lar writes and deletes only where a folder really is.** Each folder of `PHOTOS_DIR` a job is to
  write in or delete is first resolved. One that a link leads elsewhere, `derived` itself included, is
  refused, so a link in `PHOTOS_DIR` never exposes a library's files. To keep the folder on another
  disk, set `PHOTOS_DIR` or mount the disk there.
- **Admins see the jobs of libraries they see, and none of a vault's.** `core.jobs.list` leaves out a
  vault's jobs, and `photos.sweep`, which runs for vaults too, as either would say that someone has a
  vault. Such a job is marked `hidden` when it is queued, and the list's indexes leave it out, so no
  page is short of it either. The server's log names photos by ID.

### Service state in `PHOTOS_DIR`

Lar keeps uploaded originals and the pictures it makes in `PHOTOS_DIR`, `DATA_DIR/photos` unless set.
That is the server's own state, not a media mount. The rule that Lar never writes to a media mount
stands.

**Lar's nightly backup covers Convex only. The originals in `PHOTOS_DIR` need a backup of their
own.** A full scan of a library makes its previews again. Restoring a Convex backup brings the trash
back as it was then, so a photo rescued since is in the trash again. Check the trash after a restore.
A photo uploaded since the backup has no row after the restore, and its original stays on the disk
unnamed, as do the bytes of an upload that was open. Uploading the file again brings the photo back.

- A picture made from a photo carries no metadata but its colour profile: no place, camera, date, or
  comment.
- A browser cannot play every phone's video, so each video also gets a web copy, `play.mp4`: the
  original's own streams when they are H.264 and AAC, else a 1080p H.264 encode inside the server's
  one encoder limit (ADR 0014). `photos.video` makes it, one at a time, after the photo is shown.

### Albums lend photos

An album (`photoAlbum`) is a resource as a playlist is, with the same sharing: a person gets `view`
or `edit`, and the household `view`. Any photo someone sees in its own place can go into an album they
may edit, once the server has read it, so a file just uploaded has to wait for that.

**One function decides who sees a photo of an album**, `sight` in `photos/lending.ts`. The album's
list, its cover, a photo's details, and the picture route all ask it, each time:

- The photo is on the timeline or in the archive of its place, so not in the trash, missing, or being
  deleted.
- A library's photo needs the viewer's own access to that library. An album adds nothing to it, so
  it does not matter who added it.
- A vault's photo is lent while the one who added it is the one whose vault it is, their account is
  active, and they still own or may edit the album. They see what everyone else in the album sees.

**Nobody passes on a photo they only see.** Adding one takes seeing it in the person's own vault or a
library they view. A photo lent by an album is in neither, so it goes into no other album.

**A photo seen only through an album shows its pictures and little else**: what a grid draws (its
date, size, kind, length, and blur), a video's web copy, and who added it, since people want to know
whose photo they look at. It does not show its file name, bytes, camera, position, time zone,
or place, nor that it is in another album. The original is refused, both its seal and its bytes,
because the file holds all of those. The person cannot archive, trash, restore, or favorite it.
`photos.assets.get` takes the album and says with `seenIn` which of the two it answers.

**Someone who may no longer edit an album takes their photos with them.** When a grant is lowered or
removed, a scheduled job deletes the entries of that person's own photos (`withdraw` in
`photos/albums.ts`). The rule above hides them at once; the job makes sure that sharing the album
with them again does not lend those photos again without their asking. It deletes every entry they
had made by then, whatever they may do since, and none they make later. If they are let back in
before the job is done, usually within a second, the photos it has not reached show until it is, and
adding one of those again adds nothing. What they added from a library stays.

**An upload changes no album's entries.** An entry names the photo, and the photo stays the same one
when its file is sent again:

- Out of the trash, it is back in each album that still has its entry, for everyone who sees the album
  and with the same count and last change, as after `restore`. An album that let go of it meanwhile,
  as when its owner may no longer edit it, does not get it back.
- With a new original, it stays in its albums and shows the pictures it had until the new file is
  read. When the date changes, its place in each album, and the cover, follow.
- When the new file cannot be read, the photo stays in its albums without a picture, and at the date the
  timeline then gives it, that of its first upload, until it is sent and read again.
- Once a photo is deleted, or is being deleted, the same file makes a new photo, which is in no album.

**An album goes oldest first**, by date and tie, where the timeline goes newest first. A timeline is
opened to find something recent; an album tells one trip or one year from its start. Its cover is the
newest photo that the viewer sees.

**Counts.** An album's details keep how many entries it has, moved in the transaction that writes them.
Its owner and collaborators see that count, so they can tell that it holds photos they cannot see. It
holds those in the trash or missing too, so a client must not call it the number of photos one sees.
A viewer gets `null`: the stored count would say how many are hidden from them, and counting what
they see would read the whole album. `updatedAt` does move for a viewer when a photo they cannot see
is added or taken out, so they can tell that something changed.

**A full page does not tell a viewer of hidden photos.** It reads past them, looks for one photo more
than the page holds, and stops its cursor at the last photo it shows. One call looks at up to 1,000
entries, and a page that has looked at them all is short, which says that some are hidden. Its cursor
still stops at the last photo it shows. Only a page that shows none ends at a hidden one, whose date
is then in the cursor.

**Each page is read on its own**, so an album that changes between two pages can miss a photo, or
repeat one whose date changed. An open page that a client keeps live stays right.

**Limits.** An album holds up to 10,000 photos. Convex's SQLite reads the whole of an index range,
whatever is taken of it: about 55 ms for 10,000 entries on the dev stack. So a page whose end is known
reads up to there, and only a new one reads to the album's end, which took 0.3 seconds for 200 photos.
The search for a cover goes back from the newest date in steps, a second first, then 30 times further
each time, so it asks for few entries whether an album has a photo a second or one a day. Listing 50
albums of 10,000 photos took 0.05 to 0.11 seconds with a photo every second, and 0.05 to 0.18 seconds
with one every 97 minutes, on the dev stack of a computer shared with other work. With the newest 10
photos in the trash it took 0.1 to 0.3 seconds, and up to 1.8 seconds as the first call after a
restart. An album whose newest photos the viewer cannot see, or that has thousands within one second,
can still cost up to its whole range.

A page of albums holds up to 50, and each looks at its share of the same 1,000 entries for a cover, 20
or more. So an album whose newest 20 photos are all hidden can show a cover when it is opened and none
in the list.

**Agents.** The commands are `photos.albums.*`. As with playlists, an API key makes, fills, renames,
unshares, and deletes albums, and shares none: `share` needs a session of the person's own. The
summary of `addPhotos` says that a photo added to someone else's album can be shared further by its
owner.

### Deleting

Deleting an account deletes the vault it owns, on every shelf, with the vault's counts, bytes,
favorites, and grants, in batches (`core/accounts/deletion.ts`). It deletes the albums the account
owns too, with their grants and entries. The photos its vault lent to other people's albums leave them
with the vault. Those it added from a library stay, as they do when a person leaves. An album is not
handed to a collaborator as a playlist is, since it holds what its owner chose to show of
themselves and of others. It never looks for someone to take a
vault over, whatever grants the vault has, and a grant on someone else's vault goes alone. The count
of deleted rows that admins read leaves out everything of photos, so it does not say how many a
person had, nor whether they had a vault. How long the cleanup took still grows with the vault.
Removing a photo library deletes its photos through the purge every library has.

Deleting an album deletes its row and grants at once and its entries in batches, and never a photo. A
photo that is deleted, with its vault or library or alone, first leaves every album and each one's
count.

Both purges find their photos through the month counts (`photos/walk.ts`), one index range a month
and as many months as fill a batch. One range over the whole place would cost its photos squared.
A vault's unfinished uploads and receipts go after its photos. The same transactions list the files
behind them for `photos.sweep`, which deletes them at its next hourly run.

An account's photos go in this order: the vault's grants, its photos with up to five favorites and five
album entries each, its uploads, the vault, the person's own albums, and their favorites of libraries.
Each batch takes the first of these that is left and keeps no cursor, so one that runs after a stop
goes on where the last ended, and every album's count is right in between. The largest batch, 100
photos in 500 albums, read 3,600 documents and wrote 1,700.

## Consequences

- `photos` is a content domain: a library kind, the scopes `photos:*`, a command group, a job kind
  `photos.scan`, and a worker pool. An API key or an agent reaches photos only when given one of those
  scopes.
- An admin who needs to know what fills the disk sees no one's vault size through a command.
- A person's favorites keep rows for photos no longer shared with them. Lists leave those out, and
  they return when the photo is shared again.
- An unfinished upload keeps its room for a day after its last use unless its client gives it up. The
  same person sending the same file goes on with it instead of starting another.
- `PHOTOS_DIR` is one disk, and moving it means moving `lar-photos-id` with it.
- An owner sees who added a photo that only their album shows them, and not who added one of a library
  they see. They cannot stop a collaborator's photo from leaving when that person leaves.

## Alternatives rejected

- Sending uploads through Convex's file storage. The originals would then be in the core's database
  folder and in each nightly export, and would be copied to be read by a tool.
- The tus protocol. It has parts Lar does not need, and its client would be one more dependency in
  every app. The routes take its idea of an offset.
- A vault as a private library. An admin would make it, see it in their lists, and get it when the
  owner's account is deleted.
- Letting a shared device open a vault behind a code. Adult tiles open freely by default, and a
  person would have to know to add a lock.
- An album that copies the photos put into it. It would double the disk they take, and go on showing a
  photo that its owner deleted.
- A signed album in the seal. Every photo would have a seal for each album it is in, and the core
  would still have to decide on each load whether the album lends it.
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
