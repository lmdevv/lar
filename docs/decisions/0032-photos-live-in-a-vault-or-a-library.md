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
scan of photo folders, reading files into dates, previews, and web copies, serving them, uploads
into a vault, deleting a vault's files, albums with their commands, the trash that empties itself,
the web client, a limit on how much room a person's photos may take, Live Photos, and the iPhone and
iPad app with its timeline, its viewer, and its uploads ("The iOS client" below, and ADR 0020, "The
photos iOS app as built").

## Decision

### A photo has one place

A photo's place owns it and decides who sees it.

- **A vault** (`photoVaults`) is one person's own photos, at most one a person. It is a resource
  type of its own. Its owner holds `manage`, and its `shares` are all empty, so the sharing commands
  do not take one: they answer alike whether a vault exists or not, and give nobody a grant on it.
  Opening its photos takes being its owner as well as the grant. An admin and the server's owner see
  none of it but how many bytes a person's photos take, which they may limit (below). That is alike
  for an empty vault and for none (ADR 0005). It is not a library: libraries are made by admins,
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
- `photoTrash`: one row for the server, with the clock that time in every trash is counted on
  (below), the hourly note that is to come, which daily run of the trash is the current one, and
  whether the next is asked for.
- `photoVaults`: whose vault it is, when they last emptied their trash, the latest time a photo had
  in it, and when their account was last reactivated, from which the days in the trash count. The
  bytes it holds are a sharded counter (ADR 0013), not a field, so an upload does not rewrite the
  row every access check reads.

A photo's life is a union by place and shelf, not loose flags. A vault's photo is on the
`timeline`, in the `archive`, or in the `trash`; a library's is on the `timeline`, or `missing` while
its file is gone. The clip of a Live Photo is on the `clip` shelf of either (below). Either is
`purging` at its end: no read shows it while the rows that point at it are deleted in batches. The
archive and the trash each carry the time that put it there, and a photo trashed out of the archive
remembers that, so a restore puts it back.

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

Each command answers the photos it did change, and a move the shelf each is on now, so taking a
change back takes back what it did and no more. A photo that has gone elsewhere since stays there:
the way back from each shelf takes photos from that shelf alone, and `photos.assets.trash`, the one
command that takes them from two, moves only those on the shelf its `from` names.

### A Live Photo is one photo

An iPhone writes a Live Photo as two files, a still and a clip of about three seconds, with one id in
both (`liveId`, Apple's `ContentIdentifier`). The still is the photo, and the clip is played from it.

- **Each file keeps a row of its own.** The still names its clip in `clip`, and the clip is on the
  shelf `clip`, which no list reads and no count adds up. So the join is one field and one shelf, and
  reading, scanning, uploading, and deleting go by file as for any photo. A page of the timeline reads
  nothing more: a tile is live when its row names a clip.
- **The id alone joins them, inside one place.** Names, folders, and dates have no say. `movePhotos`
  looks at every change (`photos/live.ts`), finds the files of the place with that id by an index, and
  joins or parts them in the transaction of the change. So the order in which the files are sent, found,
  or read makes no difference, two that are read at once meet the same rule, and there is never a clip on
  its shelf that no photo names.
- **One id can be on more than two files.** A library can hold a full-size photo and a smaller shared
  copy under one id, each with a clip. The largest still goes with the largest clip, the next with the
  next, and files of one size go by name. A still left over is an ordinary photo, and a clip left over an
  ordinary video. A file that comes later can change who goes with whom. Where a photo is, in the trash
  too, has no say, so each keeps its own clip wherever a person puts it. One change pairs up at most
  16 stills and 16 clips of an id in a place, the first by name, which bounds what it reads. What is
  joined and past those stays joined until either file changes.
- **What a person does to the photo goes for both files.** Commands that change something take the
  photo and answer `not_found` for its clip, and `photos.assets.get` answers the photo for either. The
  bytes of both count in the vault, and deleting the photo for good deletes both originals.
- **A duplicate that is deleted leaves its clip to the photo that is kept.** While another still of
  the id is on the timeline or in the archive without a clip, the clip of one that is deleted for good
  stays, and is paired by size again. Of several no more stay than such stills wait for: the largest of
  those deleted in one batch. So who deletes an export that had the clip does not lose the clip, and an
  emptied trash holds nothing that it was asked to delete.
- **A clip is a video again once its still is gone:** when a library loses the still's file, or a new
  still says another id. It is then where the still was. A video that a still joins hands its favorites
  and its places in albums to the photo, which keeps them. One that was in the trash by itself leaves it.
  A still in the trash has its 30 days start again when a clip joins it that was on show by itself, as one
  just uploaded is. A clip that was in the trash before brings its own time along, if it is later. One that
  another photo on show had, or one just deleted, changes nothing. So a clip whose place a larger one takes
  can go with a duplicate in the trash sooner than 30 days after it came. The photo on show has the larger.
- **A clip opens for who sees its photo, and for nobody else.** The picture route asks about the photo
  that names it, also through an album. `photos.assets.get` answers the clip's id, version, and seals
  with the photo; an album lends the web copy and not the original.
- **Sending either file again** answers the photo, and brings it out of the trash with both.
- **A changed file stays joined until it is read again.** The photo shows what it did, and then the new
  file says what it is. One that cannot be read any more has no id, and its partner is on its own.
- **A library that lets go of a folder** joins its files to nothing, and a change to any file of an
  id parts those of the folder that still are. The purge that is on its way walks each shelf once, and
  would miss one that went to the clips behind it. It would also delete what a video of another folder
  had handed to a photo of this one. Files whose folder comes back first join when they are read again.

### Filling a vault

A client sends a file to the server's own routes, in one request or in chunks
(`@lar-media/contracts/photo-uploads` says how; the SDK's `PhotoUploads.upload` sends chunks, for the
web client and `lar photos upload`). The server holds the bytes and says how many there are. The core says whose an upload is, what the vault
has, and what becomes of it (`photos/uploads.ts`).

- **Start, chunks, end.** `POST /api/photos/uploads` with the file's name, size, date, and SHA-256
  answers that the vault has it, or an upload and the offset to go on from. Each `PATCH` adds bytes at
  its `Upload-Offset`, any part of what is left or all of it. The last one finishes the upload and answers its photo. A chunk
  without bytes answers how far the upload is, and finishes one that has them all, so a client needs
  no other call after a dropped connection. The answer is kept for seven days, so asking again gives
  the same one.
- **An offset is a promise.** Bytes wait in `incoming/<upload>.part`, and the server answers their
  number only once they are flushed to the disk. A chunk that starts anywhere else is refused with the
  right offset, so a chunk sent twice counts once. What came of a chunk that was cut off is kept.
- **A long request is written in pieces of 8 MiB.** After each, the server flushes the file, sees
  that it has all the bytes that came, and looks at the disk's room for the next. So a server that dies
  loses at most a piece, memory holds no more of a request than what is being written, and a photos folder
  that was swapped for another in the middle ends the request.
- **The phone resumes by itself.** iOS sends a file while the app is closed, as one request, and knows
  how to go on with a cut one only through the IETF's resumable uploads
  (`draft-ietf-httpbis-resumable-upload`). So the same address speaks interop versions 3 to 6 of the
  draft: `104` with the address to resume at, once the bytes are let in and before the first is read;
  `HEAD` for the offset; and a `PATCH` for the rest. iOS 27 speaks version 6. A client of another version
  gets no `104`, and asks as every other client does. For a file the server has a part of, the client puts
  the first byte it sends into the address (`?from=`), since the draft counts a request's bytes from its own start.
  Three answers follow from what iOS does with them:
  - `HEAD` says `Upload-Complete: ?0` also when all bytes are there. iOS takes the answer to `HEAD` as
    the upload's when it says `?1`, and that has no photo in it. With `?0` it sends an empty `PATCH`,
    which answers the photo.
  - Any status but the draft's own ends the upload for iOS, a 503 too. So where the client can only go
    on, as when its body stands still or the server stops, the server closes the connection instead. Lar's Caddy does the same
    for such a request while the media service restarts, where it would answer 502.
  - `HEAD` never answers 423. It waits for the request before it to end, or to begin the finish, which is
    when the server has all bytes. When neither comes within 20 seconds, as when the core does not
    answer, the server closes the connection, and iOS asks again by itself.
- **One request at a time** writes or finishes an upload; another gets 423 and asks again. A `HEAD` of the
  same person ends the one that still sends, since a client asks for the offset only when it lost that
  connection, which the server may not see for minutes. It answers what that one left, flushed. A request
  that was asked about before its bytes were let in brings none, and hears no `104`. Once all
  bytes are there nothing ends the finish: `HEAD` answers the file's size, and an empty chunk of the
  draft waits for the photo. Decisions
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
  server refuse other bytes. A client that cannot take one may leave it out.
- **Sending a file again is the way back.** It takes the photo out of the trash. It has one that
  failed all its tries, or whose video copy did, read again. And when the original is gone from the
  disk or cut short, the new bytes take its place under the same photo.
- **Room is decided in one place.** What every unfinished upload is still to bring, and 2 GiB, must
  fit on the disk, or the upload does not start. A part that no unfinished upload has takes room and
  promises nothing. A chunk is let in only when all of it fits beside the rest of those that
  are on their way. The disk may still fill up with other files, so each piece of a long one looks
  again, beside the pieces of the others, and the request ends when there is no room. Uploads never go into
  the 2 GiB, however many run at once. The answer is 507. The 2 GiB are what photo
  jobs leave free as well, since the core's database shares the disk by default.
  A vault has at most 100 unfinished uploads. A person's limit (below) is looked at in the same place
  and transaction, before the disk.
- **An unfinished upload waits one day** from its last use, its room promised to it meanwhile. Then
  `photos.sweep` finishes it if all its bytes are there, and otherwise deletes them. One it can do
  neither with stays, and holds none of the others up.
  A request that lasts tells the core that its upload is in use, once an hour, as it begins a piece.
- **A refusal comes before the body.** Everything that can be said without the bytes is: the session,
  the upload, the offset, the size, and the room. The answer goes out at once, also to a client that waits
  for `104` and sends nothing until then. A client that is still sending when the connection closes may
  lose the answer with it, so the server lets what still arrives go by: a chunk of up to 8 MiB for as
  long as it moves, five minutes at most, and a longer one for five seconds. Behind Caddy it is Caddy that closes the
  connection, half a second after the answer. Chromium and Node read the answer before that on a line of
  6 Mbit/s. One that lost it asks with an empty chunk, which hears the same refusal, or the offset.
- **A request may last as long as it moves.** Node limits how long any request may take to arrive, so
  the server runs without that and gives each request with a body the same five minutes itself, which this
  route alone lifts, once it has let the bytes in. From then on 30 seconds without a byte end it. What a slow
  client holds until then is one connection, its own upload, and the room its file was promised, which it
  holds without a request as well.
- **A request ends with its session,** as a download does: signing out, a suspension, a deleted account, a
  password reset. The server watches the session while bytes arrive, keeps what came, and answers 401. The
  access token is checked when a request starts. iOS resumes with the token it began with, so one that
  expired meanwhile ends the upload there, and the app begins the rest anew.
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

### How much room a person's photos may take

An admin may limit how much room each person's photos take. There is no limit until one is set, and
without one only the disk is the limit.

- **What counts is what a person could do something about:** the originals in the vault, the archive
  and the trash included, and all of what its unfinished uploads are to bring. The photos of
  libraries don't count, nor do previews and browser copies, whose number and size are Lar's choice. A
  photo whose original is lost counts on, and sending the file again takes no more room. That is told
  by its hash and its size: a file that names the hash with another size is a new one.
- **An unfinished upload counts whole from its start,** however much of it arrived. So whatever was let
  in fits at its end, and giving it up, or letting it expire, frees all of it.
- **An upload that does not fit is refused before it starts,** in the transaction that starts it, so
  two at once can't both take the last of the room. A file the vault has already is still answered as
  there, one that was started goes on, and moving within the vault or out of the trash is never
  refused. A limit below what is taken deletes nothing and only refuses new files.
- **The refusal says whose limit it is,** `This doesn't fit in the 50 GB your photos may take`, and to
  empty the trash where there is something in it and the file could fit in the limit. With a limit of
  0 it says `You can't add photos: your limit is 0`. It is a `conflict` (409) and not the 507 of a full
  disk: a client asks for each file after it all the same, since some may be there already.
- **The total is never added up from the photos.** A vault's bytes are a counter that `movePhotos`
  alone changes, in the transaction that writes the photo, and what a restored backup brings back
  agrees with its photos. The unfinished uploads are at most 100 rows. Starting an upload
  always reads those, to find the one that goes on, and the counter only where there is a limit.
- **Whoever may manage people sets it** (`limitPhotos`, ADR 0005): an admin, for anyone in the
  household, the owner and themselves included. It is on the person's own row, so it can be set
  before their first photo and goes with their account.
- **An admin sees the bytes and the limit and nothing else:** no count, name, date, or place, and not
  whether there is a vault. The number is exact, and an upload counts from its start. So an admin who
  watches it learns when a person adds or deletes photos and how many bytes each time, which is the
  exact size of a file that comes alone. That is the price of a limit someone else can set.
- **The person sees both** in the trash, where the way to free room is, and over the timeline once they
  have a limit. There the line lies in the empty room over the first month's name, so the timeline
  doesn't wait for it and nothing moves when it comes. Sizes are decimal: 1 GB is 1,000,000,000 bytes,
  as disks are sold and as the rest of Lar counts.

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
  can bring about. It goes through the list in stretches of time, as the trash is emptied (below), so
  a long list, as a large trash leaves, is not read whole for each page of it. A job deletes at once
  only what no photo ever named, such as what a stopped attempt left.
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
back as it was then, so a photo rescued since is in the trash again, with 30 days to take it out
(below). Check the trash after a restore.
A photo uploaded since the backup has no row after the restore, and its original stays on the disk
unnamed, as do the bytes of an upload that was open. Uploading the file again brings the photo back.

- A picture made from a photo carries no metadata but its colour profile: no place, camera, date, or
  comment.
- A browser cannot play every phone's video, so each video also gets a web copy, `play.mp4`: the
  original's own streams when they are H.264 and AAC, else a 1080p H.264 encode inside the server's
  one encoder limit (ADR 0014). `photos.video` makes it, one at a time, after the photo is shown.

### What every client decides alike

`packages/photos-core` holds the rules that draw nothing: the lists and their pages, the months a
grid shows, the order, dates and words, the pass, the tries for a picture, returns, selection,
changes with Undo, the places in a stack of months, and the date scrubber's track. The web client
and the iOS app use it, so it has no React, no DOM, and nothing Hermes lacks. What differs by client comes in from outside: the paged store (`paging.ts`), the
words for a failure (`failure.ts`), how a message is shown (`telling.ts`), and how a person's return
is noticed (`returns.ts`). Where photos go on the screen, and what a pointer, a key, or a dropped
file does, stays with each client.

### The web client

- **One screen for each list:** the timeline, favorites, the archive, the trash, the albums, and each
  album. The archive and the trash show only for a person with a vault, since a library's photos have
  neither.
- **An open photo is `?photo=<id>` on its screen's address,** so back closes it, and the address opens
  it for anyone in the household who may see it. Others read that the photo is gone.
- **The client puts photos in the server's order:** each tile carries `takenAt` and `tie`, which the
  timeline sorts by, so a range over photos of one moment takes the ones it shows. An album goes
  oldest first, in the same grid and viewer, which are told the order of their list.
- **One pass opens every picture.** The page asks for the next one before it ends, and at once when the
  server refuses it. A video whose pass ended goes on from its place.
- **Undo takes back what the newest change did, by the server's answer,** and only where the photo is
  still as that change left it. Ctrl+Z belongs to a change from the moment it is made, and waits for
  its answer. It never falls through to the change before. For hearts the last wish wins, and an Undo
  is a wish like any press. A photo that was deleted meanwhile, as from an emptied trash, is said to
  be gone.
- **What is asked of a photo waits for what was asked of it before.** A change can take several
  commands, as for more than 200 photos or one the server refuses, and a later change must not come in
  between. Changes to other photos do not wait.
- **A press in the viewer is for the photo that was at rest on the screen when it began,** and counts
  only if it ends on the same control, with that photo still at rest. Older and Newer are the same
  control whichever photo is open. One rule decides that for the pointer, the keyboard, and a screen
  reader. A second click within half a second does nothing when the first brought up something else to
  press, and a press that did nothing starts no new half second.
- **Each request for a picture or a video ends, and the tries are few.** After them the picture waits
  for a reason to try again: the connection or the page is back, or the person opens the photo or
  presses Play. Returns within ten seconds of the last count as one, for the pictures that were there
  when it came.
- **Zooming into a HEIC shows its 1440 px picture for now,** as for any file that not every browser
  draws. The rest show their own pixels, and Download always gives the file itself.
- **A person who sees more than 16 places is told there are too many photo libraries to show
  together.** The client has no way to choose among them yet.
- **Files are uploaded by a button or by dropping files and folders anywhere on the page,** and one
  place in a corner of every screen says how it goes until the person closes it. The button is on
  every screen too, but on a small phone only on the timeline: the other screens' bars have no room
  for it beside their name. The state is a plain module (`upload/uploads.ts`) that lives as long as
  the session's screens, so nothing the person opens or leaves touches it, and it stops only when
  the session is over or is another one: a server that cannot say whose session it is stops nothing.
  A session without `photos:edit` has no button and takes nothing dropped. A folder is part of the
  uploads from the moment it is dropped: its files go while the rest is still looked for, and Stop
  ends the looking too.
- **Files go to the timeline whichever screen is open,** an album too. Over any other screen the page
  says so while files are held over it, and as they go, with a link there.
- **The browser takes each file's hash first, in JavaScript in a worker.** At a plain HTTP address
  it has no `crypto.subtle`, which would also want the file whole. A file is read 4 MiB at a time to
  be hashed and a chunk of 8 MiB at a time to be sent, so no more than that of it is in use at once.
  One of 4.5 GiB took 80 seconds to a server on the same computer, about 27 of them for the hash. The
  worker's code loads five seconds after a page opened, so the first file can wait for a server that
  is then out of reach as any other does.
- **Four files are hashed and sent at once.** Twelve photos of 4 MB took 6.3 seconds one by one over
  an emulated 100 Mbit/s with 5 ms of latency, 4.6 three at a time, 4.4 with four, and 4.3 with six;
  on 20 Mbit/s with 40 ms, twelve of 1 MB took 8.0, 6.0, 5.5, and 5.5. A browser opens six
  connections to a server at a plain HTTP address, and the page's pictures need some of them.
- **A failure stops only the files that would meet the same.** With the disk full those are the
  files at least as large, since a smaller one may fit. That answer is `rate_limited`; a photos
  folder that is missing or on two disks is `internal`, and like the end of the session it stops all
  of them. Either holds for the files a folder still gives, until the person tries again or begins
  anew. A file's size is asked of the browser only once its turn has come, since the first such
  question takes about 0.2 ms a file and thousands of them would hold the page up.
- **A server out of reach is no failure.** The page says that it reconnects until the server has more
  of a file than before, and goes on from its offset. The SDK's upload has the one rule for the
  waits: with someone there to see it, it never gives up. It asks again after half a second and then
  twice as long each time, up to 10 seconds, and sends bytes again that the line broke on up to a
  minute later, so a line that breaks on each chunk carries little for nothing. It goes on at once
  when the browser is back on a network. The CLI, with nobody to stop it, gives up after two minutes.
- **A refused token is renewed once,** as for any other call, and the file goes on if the session is
  the same.
- **Stop gives what is unfinished up at the server,** which frees its room, and so does a file that
  changed while it was sent. Nothing new is asked after it: a wait for the server ends at once, and
  only a start that is on its way is heard, to give up what it began. A page that closes gives up
  nothing, so the same files picked again go on where they were. While files go, the browser asks
  before it closes the page.
- **Files are sent only as the person who picked them.** When another tab signs out or signs in as
  someone else, the page stops them.
- **Photos shows on the account home for each session that may put photos there,** also before the
  person has any, since that is where the first ones go in. A person's tile on a shared device holds
  no photos scope, so the home leaves Photos out, and the client asks for nothing there and says so.
- **An album's photo that is not of the person's vault is asked for by way of the album:** its
  pictures' addresses name the album, and so does the question for its details. When the answer says
  that the album lends it, the viewer offers no original, no favorite, no archive, and no trash. The
  timeline's rule holds for a photo the person also sees in its own place.
- **The client says who will see the photos before they are shared:** in the share dialog, and where
  photos are put in an album.
- **Adding to an album and removing from it are changes like any other,** with the same Undo, by the
  photos the server says it added or took out. A photo that someone else added from their vault only
  they can put back, so the client asks before it takes one out, and before a change to the sharing
  that takes someone's photos out with their right to edit.
- **Closing a dialog takes back nothing the person pressed in it.** The change is made, or the
  client asks about it on whatever screen is open by then, or says that it failed. A late answer
  closes and clears nothing but what asked for it. A question that opens by itself takes no answer
  in its first half second, has the focus itself, and stays when the person clicks beside it, so
  typing or a double click that was meant for something else does not answer it.
- **An album that is deleted or no longer shared while it is open is said to be gone,** and the photo
  open in it closes. A photo that is taken out while it is open is said not to be in the album.
- **An album's header counts the photos the person sees** once all of them are loaded, and until then
  what the album holds, as the list of albums does.
- **The albums are listed whole, the one that changed last first.** The server pages them by id, so
  the client loads every page before it draws any, and draws more covers as they are scrolled to.
  Where photos are put in an album, the albums keep their places for as long as the list is open.
- **The end of an album is there once all its pages are,** as each starts where the one before it ends
  and the server counts no months of an album. The date scrubber's End holds on to the end until then.
- **The trash says how many whole days each photo has left,** by the device's clock and `goesAt`. A
  photo stays at least that long. On its last day it "goes soon", since the daily run takes it.
- **Emptying the trash asks first, about the photos that are there once all that was asked before is
  done,** and deletes those alone, whatever is put in the trash until the answer reaches the server.
- **A Live Photo plays when it is asked to, once.** A tile has a small mark and no length. The viewer has
  one button over the photo, which plays the clip in the photo's place and goes back to the still.
  Nothing plays by itself, so `prefers-reduced-motion` changes nothing. Zooming, turning, or closing ends
  it. A clip that fails to load has the same tries as any file, under a ring that says it is loading,
  before the page says that it can't play here. The button is under the bar, where no message covers
  it and the narrowest phone has room.
  Download saves the still, and More the clip.

### The iOS client

- **The months' counts alone lay the timeline out.** Every tile is square and every month's height
  follows from its count, so the grid is as high as it will ever be before any photo is loaded, and
  the date scrubber is right from the start. The app draws only the photos around the screen, and
  past them months with their names and empty squares, so no stretch is ever blank.
- **What the person looks at stays where it is** when photos come, go, or load, when a pinch changes
  how many are in a row, and when the device turns. The photo in sight is the one that is held, or,
  under a pinch, the one between the fingers. At the very top the newest photo is shown as it comes.
- **A pinch goes through three steps,** 3, 5, or 8 in a row on a phone. A screen 600 points wide or
  wider keeps the photos' size at each step instead, so turning an iPad changes how many fit. The
  phone keeps the step. It is a pinch when both fingers move against one another, and, when they came
  down together, also when one stays and the other comes to it or goes. A finger that goes past a
  thumb that rested there before scrolls, as in Apple's Photos, and the scroll goes on under a pinch
  and after it. iOS's own pinch takes any two fingers whose distance changes, so the app judges them
  itself.
- **A tile on the screen with no picture yet shows its blur in the frame it comes in.** The blur is
  drawn there and then, and a picture that any tile shows is found in memory at once, so the grid is
  never bare as a pinch changes it. Otherwise both would wait for the disk, one image after the other.
  Blurs past the screen's edge are drawn off the main thread, so a fling stays smooth.
- **A drag of the date scrubber asks for photos where it rests,** 120 ms on one place, and a tile
  that goes by faster than three screens a second shows its blur and asks for no picture. A picture
  whose tile left the screen is no longer loaded, and the ones on the screen load before those
  around it.
- **The phone keeps pictures by photo, version, and rendition,** never by address, since the pass in
  the address changes every few hours. They take 500 MB at most, with the ones shown longest ago
  deleted first, and a picture that was not shown for seven days goes too. iOS's image cache does
  both when the app goes to the background. They are out of the phone's backup.
- **The pictures kept are one session's.** Signing out, another person signing in, and changing the
  server delete them all, and no picture is drawn before that is done. A session that ended while the
  app was closed is dealt with the same way at the next start.
- **A photo that is no longer shared is not drawn, but its pictures lie on the phone for up to seven
  days** after they were last shown, until the app next goes to the background. Nothing in the app
  can ask for them by then: only a photo in a list is drawn, or the open one until the server says
  it is gone.
- **iOS's own cache of web answers gets no room on disk.** It would keep each picture a second time
  under its address, with the pass in it, where signing out does not reach. The local module
  `url-cache` turns it off at launch, since nothing in JavaScript can.
- **The answers saved for a start without waiting are the months and the newest page,** so the first
  screen is there before the server answers. They stand in only while the server may still answer.
- **The viewer is over the grid, not a screen of its own.** The photo grows out of its square and
  closes into the square of the photo that is open by then, since the grid goes along under it. iOS's
  own scroll views swipe and zoom, one in the other, so a swipe goes on from the edge of a zoomed
  photo. A person who asked for less motion sees it fade. A link that opens another screen closes it at
  once, as the screen would be under it. The sheet with a photo's details is there only while a photo
  is open, so it closes with the viewer, whatever closes that, and no link opens it.
- **An open photo loads in three steps.** Its blur and its tile's picture are there at once, then the
  1440 pixel picture comes, for the photos on either side too. Only a photo that is zoomed into loads
  its own file, if that has more pixels. iOS draws it at 32 megapixels and 16,384 a side at most, 128
  MB in memory, so 48 megapixels are drawn a fifth smaller. What it zooms into is never written to the phone.
- **The app loads a video in pieces of 8 MiB at most itself,** in the local module `film-loader`. A range of
  `play` answers no more than that, and iOS's player takes an answer shorter than what it asked for
  as broken. So each piece is checked anew, and the phone keeps none. When the pass ends, the video
  goes on from its place at the new address. `ios/engine` decides all of it without iOS, so its tests
  run without a phone. A piece belongs to the address it was asked of: an answer that comes late says
  nothing of the newer one.
- **Pieces are small once a video runs.** iOS then wants all the rest of it every two seconds, takes
  two seconds of that, and has enough. So the first piece of each such time is 512 KiB, and they grow
  while iOS goes on listening, as it does on a slow line.
- **A file that changed on the server is loaded anew, never mixed.** The video goes on from its place.
  One that changes again says so, and is loaded when the person asks.
- **iOS's player gets a made-up name for a video,** such as `lar-film://<random>`. It writes what it
  plays into its errors and logs, and the real address holds the pass.
- **Saving asks only to add photos,** the first time. The app gets the photo's own files, byte for
  byte, gives a Live Photo to iOS as one photo with both of them, and then deletes its copies, which
  it also does after sharing, when something fails, at a sign-out, and at each launch. iOS keeps the
  part of a file that has come in the app's `tmp`, under a name of its own (`CFNetworkDownload_…`),
  and leaves it there if the app is closed meanwhile. The sign-out and the launch delete those too, and
  nothing else in `tmp`. Only saving and sharing load files that way. A sign-out closes the share
  sheet too. A phone with no room for a file says so, and does not load it again.
- **The share sheet opens over the photo it was asked for.** A finger that is down goes on dragging
  under a sheet, so the sheet waits until the pages rest, and comes only if its photo is still the
  open one. The pages stand still while it is up. If they don't rest within ten seconds, the share
  says that it failed.
- **A photo that is gone says so in its place** and stays there until the person goes on. One that
  was archived or put in the trash stays too, and the bar says where it is.

**Sending photos from the phone.** The + opens iOS's own picker, which runs outside of the app and
hands over only what was picked, so adding photos asks for no permission. The native module `photo-sender`
does the rest without JavaScript, which iOS does not run while the app is closed.

- **What was picked is copied first.** The picker's files are gone once the app is ended, so copying
  comes before sending, into an outbox out of the phone's backup. Reading stops while that holds
  4 GB, or the phone has less than 1 GB left. A photo that was not copied when the app was ended
  says that it has to be picked again.
- **The file is the library's own, byte for byte,** and a Live Photo's are both of its files. One that the
  phone hands over without its still or its clip is not sent as half a photo, and the list says so. A photo
  that was changed in Photos, if only its date, comes as the new file iOS makes of it, as the picker
  gives nothing else. Only the right to read the whole library would give the untouched one.
- **Each file is an `Item`, a state machine on disk.** Each step is written down before the next
  begins, so a kill at any moment leaves a step to go on from. A task's number is written down before
  iOS gets the task: a task that ended unseen is then asked about, and what an older one says late
  changes nothing.
- **No copy is deleted for want of something to read.** A queue that can't be read now is read again
  later, and until then nothing is sent or deleted. One that is damaged, or has files of another
  release, is begun anew from the copies, whose names say whose they are.
- **Only Lar's answers count.** At the server's address on another network may be a printer, or a
  hotel's page. So an answer that is not in Lar's form has the sender ask `/api/health`, which only
  Lar answers with its release. Without that the server counts as away, and the photos wait. With it,
  a proxy in front of Lar is in the way. The photos fail, and the app names the reason, when it refuses
  them twice in a row, or only has errors six times in a row, as one that is starting gets over those.
  What a background task brings back is never decisive alone, as iOS may hand it over hours later, in
  another place.
- **iOS sends a file's whole rest as one request,** in a background session, and goes on with it by
  itself. Any status ends the task, and then the sender asks the server how far the file is and hands
  over the rest, with a token of that moment.
- **Something always wakes the app.** While a file is neither over nor with iOS, one small request
  waits with iOS until Lar answers, after a minute at first and an hour at most. Only a swipe
  out of the app switcher ends that, as it ends everything iOS does for an app. The list of uploads
  says so. iOS gives a wake half a minute, and hears that the app took it in without waiting for the
  queue. Each step that goes on asks iOS for its own time.
- **What the sender tells names the session it is about,** and has a number that goes up. The app shows
  and speaks it in that session alone, and never an older word after a newer one. Until it knows, it
  shows nothing.
- **A file belongs to a person on a server.** Signing out, changing the server, and someone else
  signing in delete the copies and end the tasks. A session that only ended keeps them, unsent, for
  the same person to sign in again: nobody chose to leave, and the photos may be nowhere else.
  Connecting to a second address of the same server is no change of the server: it ends the session,
  and the photos go on once the same person signed in there. The app knows such an address by the
  core's, which the server names the same at each (`CONVEX_PUBLIC_URL`). Where it names none that a
  phone can use, a second address counts as another server.
  Where someone's own step would delete photos that wait, the app says so first, in its question to
  switch or sign out, or in one it asks only then. For a link or a code it then finds the server
  before it asks, as only the server's answer tells a second address from another server.
  An invite signs someone else in, so one that opens at a second address is asked about like one at
  another server. Who signs in by hand, where nobody is signed in, is asked nothing.
  An answer counts only while the screen that asked is there, with the same person on the same server.
  iOS keeps an alert open over whatever comes next, and then its button does nothing but close it.
  The moment a session ends here, all that iOS still has of it is called off. Each task has a number,
  and a file takes a new one whenever its person leaves or comes, so what an old task or an unfinished
  step still says counts for nothing.
  Neither signing in nor signing out waits for the sender's files to open. Whose they are is looked
  at each time they do, before anything is sent.
- **The reasons a file fails are one table,** `upload-troubles.json` in `packages/photos-core`. The
  sender's tests hold it to the table, and the words beside it are the web's.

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
because the file holds all of those. The person cannot archive, trash, restore, or favorite it, and
its `inVault` is false for everyone but its owner, so a client offers them no change.
`photos.assets.get` takes the album and says with `seenIn` which of the two it answers, and with
`inAlbum` whether the album shows a photo the person also sees in its own place. An album's list says
of each photo with `lent` whether only the album shows it to them.

**Someone who may no longer edit an album takes their photos with them.** When a grant is lowered or
removed, a scheduled job deletes the entries of that person's own photos (`withdraw` in
`photos/albums.ts`). The rule above hides them at once; the job makes sure that sharing the album
with them again does not lend those photos again without their asking. It deletes every entry they
had made by then, whatever they may do since, and none they make later. If they are let back in
before the job is done, usually within a second, the photos it has not reached show until it is, and
adding one of those again adds nothing. What they added from a library stays. `photos.albums.lends`
tells the owner beforehand whether someone has such photos in the album.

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

**`addPhotos` and `removePhotos` answer the photos they added or took out**, so a client can take back
just that. An editor who knows a photo's id learns from `removePhotos` whether it was in the album, also
when they don't see it there. They may take it out anyway.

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

### The trash empties itself

A photo is deleted for good once it has been in the trash for 30 days, or when its owner empties the
trash (`photos/trash.ts`). It may be the only copy there is, so one rule stands above the others:
**a photo goes only if it has been in the trash the whole time and nobody took it out.**

- **Each batch finds its photos itself**, on an index of what is in one vault's trash by when it was
  put there, and deletes them in the same transaction. No list of photos is made ahead. A restore,
  or an upload of the same file, that comes first leaves nothing to find. One that comes at the same
  moment makes Convex run the batch again. Once a batch has marked a photo `purging`, it is gone.
- **Only time the server was up counts**, on a clock of the trash's own (`photos/trashClock.ts`). The
  server notes every hour that it is up, and the clock goes on by the time since the last note. When
  that is over an hour and a half, or less than nothing, the clock stands still: the server was off,
  or its clock was set. So a server that starts with a wrong date, or goes back to the right one,
  deletes nothing early. All times kept of a trash are of this clock. Whatever is to be counted from
  a moment when the time since the last note is not known, such as a photo put there, sets the clock
  on first, so it counts from exactly then. The clock starts with the first photo put in a trash, or
  at the next 04:00 UTC, and nothing before it counts.
  - Trash stays longer where the server is not always on: about 15 weeks on one that is on for two
    days a week, and three months or more on one that is on for 8 hours a day, since up to an hour
    is lost each time it goes off. It still goes in the end on every server that is on for an hour
    and ten minutes at a stretch, whenever that is. Keeping a photo too long costs some disk, and the
    owner can empty the trash.
  - The notes cannot tell time the server was up from an outage of up to an hour and a half between
    two of them. It counts: a photo can go after 719 hours of the server being up and one of it being
    off. So the 30 days are never less than 30 days of the calendar, on a clock that is right.
  - Setting the clock by less than an hour and a half between two notes looks like time that passed,
    too. Each time that happens can shorten the 30 days by that much, and no more.
  - Convex starts its crons and the notes by the server's clock. One that is set back leaves them
    waiting until it is again where it was, and the trash waits with them.
- **One function says when a photo goes**, in the same file. Clients are told that moment by the
  server's clock as `goesAt`, on each photo of the trash's list and on the photo itself, and the
  purge goes by the same one. It is the earliest it can be: it moves back by the time the server is
  off. A client shows "gone in 12 days" without knowing of the 30.
- **The 30 days are without a break.** A photo that is restored and trashed again starts anew, also
  when taking back a restore puts it there, and no emptying from before that takes it.
- **A cron asks for the day's run at 04:00 UTC**, an hour after the nightly backup is asked for, and
  the next hourly note begins it (below). One that is asked for and not begun, as on a server that
  went off, waits for a later note. Each vault has batches of its own, one after the other with a
  quarter of a second between, so a full trash does not hold up the deleting in another. A run that
  stops is taken up the next day.
- **No batch reads the whole trash.** Convex's SQLite reads all of an index range for each hundred rows
  taken of it. So the batches look back from the photos trashed last in short spans of time
  (`photos/stretch.ts`), until they have a stretch of a few hundred photos, and delete those before
  they look for the next. Photos trashed at one moment stay in one stretch. A span grows to an
  eighth of the time looked through, so many photos behind a long time without any are still in one
  range. So no read takes more than a hundred rows, which reads that range once. A thousand would read
  it ten times, and on a slow server run into the fifteen seconds Convex gives a call, every day.
- **There is one purge.** The batches drop photos through the function that an account's deletion
  and a library's purge use, so favorites, album entries, covers, counts, and the files behind a
  photo go the same way (below). A library's photos cannot be in the trash, and the index is asked
  for vaults only.
- **Emptying takes what is there at the call.** `photos.trash.empty` notes a time on the vault that is
  no earlier than that of any photo there, answers how many photos there are, and leaves the deleting
  to batches. A photo put there later always has a later time, so it stays. One that is restored
  before its batch stays too. An emptying that stopped is finished by the next day's run, unless a
  restore came between.
- **Or it takes what its owner looked at.** `photos.trash.get` gives a time with the count, the latest
  that any photo of the vault ever had in its trash, and `empty` with that `asOf` notes no later one.
  So a client that asks first deletes nothing it did not ask about, however long the answer takes. A
  count alone would not tell one photo in and one out.
- **No time in a trash comes twice.** The clock is behind for up to an hour after an outage, and can be
  when the server's is set back. So the vault keeps the latest time a photo had in its trash
  (`lastTrashedAt`), also of one that left it, and the next photo's is later. The one writer of
  photos notes it as photos go in or out. A vault without it goes by the newest photo there and its
  last emptying, and gets it before the first photo goes in or out. `emptiedAt` only says what is to
  be deleted.
- **After a restored backup its owner has to look again.** The restore starts the trash's time anew,
  a day after now or after the backup's time, and an `asOf` from before that start is refused and
  deletes nothing. But one from before the restore can also be later than the start: when the same
  archive is restored twice, when an older one is restored after two others, or when the server's
  clock was set back. It is then taken, and a photo that was rescued before the look goes too. A
  restore ends every session, so no question of the web client stays open over it. An older database
  that is put back by hand has no such step, and for the seconds until that step runs a restored one
  has not either. There the call takes everything that is in the trash, also a photo that was
  rescued before the look. It is refused only if something there is later than the look.
- **It needs `confirm`**, which the CLI asks for as `--confirm`. **No API key may call it**, though
  one with `photos:edit` may put photos in the trash: the 30 days are what gives a person time to
  notice a leaked key or an agent that went wrong, and a key that could empty the trash would take
  them away. It is no tool for an agent, for the same reason.
- **A suspended person's trash waits.** They cannot open it, so the daily run passes over it, and
  once they are back every photo in it has 30 days again. What they had emptied before still goes.

**A restored backup starts the 30 days anew.** It can bring back into the trash a photo that was
rescued since, dated long ago, and the next run would delete the only copy. The database cannot tell
such a photo from the others: what says it was rescued is what the restore replaced. So the step
that every restore runs after its import, `core/maintenance:settleRestoredJobs`, sets the trash's
clock past every time in the backup. Time in the trash and emptyings before it count for nothing, and
the run under way ends. The cost is that trash stays up to 30 days longer.

**The database names the hourly note that is to come, and is the latest only while that one is.** Not
every import has this step after it: one may be by hand, or cut off as the server stopped or lost
power. Convex keeps its scheduled calls through an import, which replaces the tables alone. So the
notes are no cron: each schedules the next, and the clock names it. An older database that was put
back names a note that came already. Convex says so of a call by its ID, and forgets a call a week
after it is done.

- **No batch deletes in a database that is not known to be the latest**, of the daily run or of an
  emptying.
- **Whatever sets the clock there starts the 30 days anew**, as a restore does: the live note, which
  comes within the hour, the cron, a photo put in the trash, or an emptying, which then deletes what
  its owner asks for.
- **The step after a restore cancels the note that the database names.** Convex goes on with an import
  that was cut off, so the backup may land only after the step. It names that note too, or one that
  came already. Only after two restores within an hour can it name one that is still to come, from
  before the first of them, and then it goes unnoticed (below).
- **Each note carries what the clock said** as it was scheduled. When the clock says less, a restore
  began this note and the database is from before it, though its own note is still to come. When it
  says more, a restore began another note, and this one ends.

The cron only says in the database that a run is wanted, so it may come twice before a note does, as
on a server that missed a day and starts shortly before 04:00. A run begins at a note, and only at one
that came its full hour after the last. Its batches start five minutes later: a note can come between
the import of a restore and the step above, which needs seconds and ends the run.

- **A backup made since the last note goes unnoticed**, since the note it names is still to come. So
  the server was up for less than an hour between the backup and the import, or for longer when its
  clock was set back in between, as the note waits with it. If a photo was taken out of the trash in
  that time, its dates in the backup count, and a run can delete it. Batches that are under way go
  on in it as well, also in the seconds before the step above. So after every such import, however
  old the backup is, [Operations](../operations.md#after-a-restore-that-failed-or-was-cut-off) says to
  restore again or to run that step by hand.
- A note that fails schedules none after it. The next 04:00, or whatever else sets the clock, begins
  the notes anew with 30 more days for all of the trash, as what would have told of an older
  database is lost. A server that is off loses none: the note waits.
- A copy of the data volume or a disk snapshot that is put back has the scheduled calls of its own
  time, so nothing shows that it is old. If its last note is over an hour and a half old, the first
  note only sets the clock on and ends any run, and the next comes an hour later. If it is an hour to
  an hour and a half old, the note at the start counts and can begin a run. So
  [Operations](../operations.md#restoring-without-the-media-service) says how old a copy is to be
  before Lar starts from it, and what to run within the hour. What an owner was emptying as the copy
  was made still goes.

A batch deletes at most 100 photos: it reads about 300 documents and writes as many. The batches share
the disk and Convex's workers with every other request, and others do notice. While a full trash is
emptied, a page of the timeline or a change to a photo can take several times as long as otherwise.
Larger batches would hold them up for longer, and reading 1,000 rows in one runs out of time on a slow
processor.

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
- An admin who needs to know what fills the disk sees how much each person's photos take, one person
  at a time, without the previews and browser copies beside them.
- A person's favorites keep rows for photos no longer shared with them. Lists leave those out, and
  they return when the photo is shared again.
- An unfinished upload keeps its room for a day after its last use unless its client gives it up. The
  same person sending the same file goes on with it instead of starting another.
- `PHOTOS_DIR` is one disk, and moving it means moving `lar-photos-id` with it.
- An owner sees who added a photo that only their album shows them, and not who added one of a library
  they see. They cannot stop a collaborator's photo from leaving when that person leaves.

## Alternatives rejected

- **One row for both files of a Live Photo.** A row is one file everywhere: in the job that reads it, the
  scan that finds it, the upload that sends it, and the garbage that deletes it. Each would have to know
  of a second, and a pair that parts would have to make a row, with a new ID that no album knows.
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
- Days in the trash counted by a job for each photo. A restored backup would lose the jobs or bring
  them back, and a photo taken out would have to find its own to end it.
- The 30 days by the server's clock alone. A machine that starts with a date years ahead would empty
  every trash that night. Refusing to run when the date looks wrong needs a second clock to say so.
- The daily run turned off after a restore until an admin turns it on. A household that forgets
  would keep its trash for good, and one that does not would delete the rescued photos that day.
- An emptying that deletes only photos the client names. It would take 50 calls for 10,000 photos,
  and a client that stops halfway would leave the rest.

## Edge cases settled

- A photo with a date before 1900 or after tomorrow files at that end, so one bad clock adds no
  month past it.
- A photo in the trash cannot be archived. It is restored first.
- Two photos taken at the same moment keep one order on every page, by a tie that never changes.
- A photo that arrives inside a page already loaded shows on that page, and none is skipped or shown
  twice.
