# 0014. Run one server process with per-domain worker caps and one transcode limit

- Status: Accepted, 2026-11-03. Amended 2026-11-10 with the pools on the core and guests' streams.
  Amended 2026-11-13 with music's pool, its art lane, and its audio transcodes, 2026-11-14 with
  music's background pool, and 2026-12-27 with data saver's Opus streams.
- Decisions: D29

## Context

Movies and music each run their own media service with their own ffmpeg children, scanner, and
limits. On one server, a music rescan and a movie transcode compete for the same CPU, disk, and
memory. Movies' NixOS module runs its media service under a system call filter, and both products
mount media read-only.

## Decision

- One server process runs worker pools and ffmpeg child processes.
- Each domain has its own caps, so a music rescan cannot starve a transcode.
- Each job kind runs in one pool, and each pool has its own cap. Music added its pool in phase 5.

  | Pool                | Job kinds                         | Cap                     |
  | ------------------- | --------------------------------- | ----------------------- |
  | `movies`            | scan, metadata, person, migration | 2                       |
  | `movies.background` | trickplay                         | `TRICKPLAY_CONCURRENCY` |
  | `music`             | scan                              | 1                       |
  | `server`            | backup                            | 1                       |

- One server-wide transcode limit covers every domain's video. Guests have the lowest priority
  under it (ADR 0007). The remux limit follows the same rules. Music's audio transcodes keep their
  own caps (amended 2026-11-13, below).
- Media mounts stay read-only.
- The sandbox stays.

## Music on the server (amended 2026-11-13)

`p5-music-server` added music's pool and moved old music's transcoder onto this server.

- **The `music` pool** runs `music.scan`, one scan at a time on a server, as old music ran its
  scans. It claims only while `core/scans:domains` answers that music has a library, like the
  movies pools. Its kind's own row in the core's job table takes its enqueues, so a rescan of
  every music library never contends with movies' enqueues (ADR 0012), and its claims never take a
  movies slot.
- **The `music.background` pool** runs `music.lyrics`, music's LRCLIB lookups (amended
  2026-11-14, p5-lyrics, ADR 0012), one at a time on a server, as old music's lyrics worker asked
  LRCLIB one song at a time. It claims only while music has a library. It is its own pool so a
  backfill never takes the `music` pool's scan slot and never waits for a scan, and its claims read
  only `music.lyrics`'s queue, so lookups queued by the thousand never conflict with a scan's
  claim.
- **The `music.artwork` pool** runs `music.artistArtwork`, one artist at a time on a server, while
  music has a library (amended 2026-12-25, ADR 0012). One lookup asks several providers and takes
  10 seconds or more, so it never shares a slot with the lyrics of the song someone is playing.
- **The art lane.** Old music collected unused artwork after each scan and at start, under its
  one job lane. The core has no job kind for it, so the server runs it in a lane of its own, one
  collection at a time: after each music scan, the artwork that scan's writes released; at
  start, and every hour after, every stored artwork no track, album, or artist uses. Old music ran
  the full collection after a library's deletion instead, which it saw in its own library list;
  the hourly run covers that, since a removed library's purge takes a while anyway. A collection
  never deletes artwork written in the last ten minutes, which a running scan may not have stored
  yet, so it needs no turn with the scans.
- **Audio transcodes keep music's caps, outside the video limit.** Old music ran two shared
  transcodes at once, a lane of two for files prepared in the background (`&finished=1`), and up
  to eight fresh encodes from an offset, and the port keeps exactly those caps. They do not take
  slots under `MAX_CONCURRENT_TRANSCODES`, which bounds video encoders: an audio encode is a
  fraction of a video one, and sharing the limit would let two movies refuse every song. A guest's
  song is capped like anyone's, as old music had no guest priority.
- **Pipes, not files, for live streams.** ffmpeg writes a live transcode to file descriptor 3
  (`pipe:3`) while it writes the cached file, as in old music. `MediaTools.startFfmpegPiped` opens
  that pipe through the same `setpriv` start as every tool, so music's ffmpeg dies with the server
  and sees only the tools' environment.
- **Data saver plays Opus on the web** (amended 2026-12-27). A browser that plays Opus in WebM asks
  for `opus-96`; every other client's data saver is `aac-128`. It runs under the same caps as the
  other shared transcodes, prepared files, and offset encodes, and is cached apart from them, as
  `.webm`.
  - WebM carries both the live stream and the finished file. Safari cuts a finished Ogg file short
    and does not play a live MP4 of Opus. The stream carries no tags, since ffmpeg writes a source's
    `DURATION` tag as a live stream's length, and a player then seeks in it as in a file.
  - Browsers differ on a WebM stream that is still being written. Safari plays one only from a path
    that ends in `.webm`, so the path of `opus-96` does. Its length is `Infinity` in Chromium and
    `NaN` in Safari, and some Firefox versions give it the length that has arrived. So the player
    also asks for more, with `&start=`, when a seek, an end, or a stall comes where that length is
    short of the song. An answer without audio ends the song.
  - It is Opus at 96 kbps with a constrained variable bitrate, which stays near 100 kbps on every
    song. The encoder's free variable bitrate sounds no better there and ran past 130 kbps, more
    than some sources have.
  - The server decides what a song needs, from the size, length, codec, and bitrate its scan stored,
    so no request runs ffprobe. Opus averaging 120 kbps or less is copied into WebM, as it has next
    to nothing to gain from a second lossy encode. Anything else is encoded at 96 kbps or under its
    file's own average, whichever is lower. A file counts with its artwork, and not by the bitrate
    it names, which can be a target or an MP3's last frame. Only Opus's is measured from its
    packets, so artwork does not get a small Opus file encoded again.
  - A small MP3 or AAC file is encoded too. Sending it as it is scores within 0.06 of the encode
    (ViSQOL, of 5), and an MP3 that does not state its length sends browsers past its end.
  - WebM takes 14 to 17 KB a minute more than Ogg around the same packets, about 2% at 96 kbps, so
    a copy is that much larger than an Ogg file without artwork. Two encodes can also pass
    their source: of a song averaging under about 15 kbps, as Opus takes at least 6 kbps, and of a
    clip under about 15 seconds, by up to about 2 KB, as part of what WebM adds is fixed and the
    encoder can start over its target.
  - A copy is served only once whole, which takes a moment, so a player seeks in it by range. A seek
    in a live stream asks for an encode from the offset, which would encode the Opus again.
  - A failed `opus-96` answers `502` rather than the original, which can be many times larger. The
    player then asks for `aac-128`, once per song.
- **Where music writes.** Finished transcodes and their timing go under `DATA_DIR/cache/music`,
  which the cache pruner keeps within `CACHE_MAX_MB` with the server's other caches, replacing old
  music's own `MEDIA_CACHE_MAX_MB`. One pruner serves the server: its hourly prune and every
  prune a transcode asks for run one at a time, and a request made while a prune runs is served
  by the next one. A file can be protected for a while, and protected files stay through every
  prune even past the bound, which they count toward. A prune checks protection under one lock at
  the moment it removes each file, never only when it starts. As old music evicted after every
  transcode, keeping that transcode, a transcode protects its files from its start until the prune
  it asks for after it finishes has run. The transcoder protects a file it answers until the
  request that asked ends. The pruner removes by
  size, recent files included, so every file a transcode is still writing (its output, its live
  copy, its timing) lives under `DATA_DIR/music/transcoding`, which the pruner never reaches, and
  moves into the cache once it is whole; the server empties that folder when it starts. Artwork goes under
  `DATA_DIR/music/art`, which the pruner never touches: the catalog names each image by its hash,
  and only the art lane deletes one. Library folders stay read-only.

## Consequences

- The deploy runs one server process. Domains share hardware through its pools.
- Adding a domain means adding its pools and caps, not a new service. Music added one pool.
- A transcode limit reached by household streams leaves no room for guest streams.
- The server never writes to a media mount. Temporary segments go to the server's own folder.
- `scripts/check-sandbox.sh` keeps running the server's tests under the module's system call
  filter.

## Alternatives rejected

- One media service per domain, as today. The product is one server (ADR 0002).
- A shared pool for every domain with no caps. A music rescan could starve a transcode.

## Edge cases settled

- A rescan that hits its domain's cap waits. It does not take a transcode's slot.
- A job whose pool is full stays pending. It never takes another pool's slot, so scrub thumbnails
  never hold up a scan, and a backup never waits for one.
- A guest stream is the first to wait when the transcode limit is reached. The core's
  `core/tickets:sessionStatus` answers `guest: true` for a guest's session, so the server knows a
  guest's stream from the ticket's session alone (ADR 0007).
- Waiting guests form one line, served by ticket, the negotiation that started each stream. A
  guest that resumes its stream keeps its ticket, so it goes ahead of guests that started later.
- A household stream that finds the limit reached while guests hold slots takes the newest guests'
  slots until it fits, preferring guests whose encoders already run over ones still starting. Each
  such guest's encoder stops, even mid-start or under a waiting request, and its session stays.
  Its next segment request waits in the line. A guest whose encoder has not started gives up its
  start instead, and its stream ends as `capacity-reached`, not as `failed`. Household streams
  leave the limit as it is when guests' slots are not enough.
- A taken slot counts as part of the stream that took it, and so does the slot of a stream that a
  newer one in its session replaces. If the taker leaves before that slot is free, the slot passes
  to whoever took the taker's own slot, and a guest's slot that passes to a household stream
  yields as a taken one does. Failing that, it counts on its own.
- A stream that a newer one in its session replaced starts no encoder. That holds when the newer
  stream took its slot before its encoder started. It also holds when the older stream claims a
  slot after the newer one holds one, as a resume can, and that claim takes nothing.
- An encoder starts only while fewer encoders than the limit run, counting every one not yet
  stopped. Taken and replaced encoders that are still stopping hold back the streams that took
  their slots, so the limit is never exceeded.
- Every ffmpeg run holds its own slot, and the slot frees only once the server knows the process
  exited. A seek or a resume starts a new run in the stream's own place. While the limit is
  reached, that run starts once the stream's previous encoder stopped. Below the limit it starts
  at once.
- A stream's encoder changes one step at a time, on a fiber the stream owns: the first run, a seek
  or a resume that starts a new run, a replacement after a failed run, a release, and a yield. A
  request only
  waits for the step it asked for. When the player disconnects mid-seek, the step still finishes,
  and the stream's next request finds it done.
- A segment, init, or seek request answers within 30 seconds, counting its wait for a step already
  in progress, such as one stuck on a hung disk, and the opening of the files it serves. Past that
  it fails as not ready, and the step goes on. A direct play or download request waits at most 30
  seconds for the library's disk before its response starts, then fails as unreadable. Reading the
  body after that has no bound of its own yet. A start answers within one bound
  from its arrival, then fails with capacity reached: the guest line (20 seconds), the keyframe
  scan's timeout, a replaced stream's stop (3 seconds), and its first run (103 seconds, enough for
  the run and both replacements recovery may start to fail, each after a diagnosis of up to
  5 seconds).
- A step that only waits, as a guest's resume does in the line, stops waiting once its request is
  gone, so the stream's next request does not queue behind it.
- No folder is deleted while the server has a file in it open. Every read of a run's files runs to
  its end once it started, since an interrupted read keeps its handle until the system call
  returns. A segment request's files are opened by the stream for that request, and the run keeps
  its folder until the response is sent. An init segment is a few kilobytes, so it is read whole and
  sent as bytes. A run's folder goes once its process exited, its reads ended, and its responses
  were sent. The stream's folder goes after every run's. A seek, yield, or release waits for the
  previous run's process to exit, not for its folder. An init kept while a stream is released has
  reads of its own too: when the stream moves to a new generation, the old kept init goes once
  those reads end, without the move waiting, and a read the move cut answers that the generation
  moved.
- Requests waiting for the same run share one read of its folder at a time, rather than one each
  per poll.
- A start claims its slot only after its disk space check and keyframe scan. A start stuck in
  either holds no slot and takes no guest's place.
- A stop waits at most 3 seconds. ffmpeg gets `SIGKILL` at once. When its exit is still unknown
  after that, the stop returns and the encoder keeps its slot until it exits. The stream's files
  stay until every run it started has exited, including a run a seek was still stopping, and only
  then are they deleted. A replaced stream ends the same way. The health response reports runs
  whose ffmpeg has not exited, closed streams' runs included, as `runsAwaitingExit`, so an operator
  can see a stuck one.
  Shutting down closes every stream at once, so it waits at most 3 seconds in all.
- The server signals its child processes, the tools and the backups' Convex CLI, only through
  Node's handle for the process it spawned, to stop them or to pause and resume a tool. Node drops
  that handle when it reaps the process, on the same thread, so a child that has exited is never
  signalled, and no server path signals a process id or a process group id. Children stay in the
  server's process group, and a stop reaches only the child itself. That is enough: ffmpeg and
  ffprobe start no processes, and the CLI runs its commands in its own process. The server does
  not use Effect's child process spawner, because it signals the child's numeric process group id
  when a run fails or its scope closes, even after the child was reaped and an unrelated group may
  have taken the id.
- On Linux the server starts every tool through util-linux `setpriv --pdeathsig KILL` and then a
  `/bin/sh` check that its parent is still the server, after which the shell becomes the tool
  under the same pid. The kernel sends no death signal for a parent that died before the signal
  was set, so a server that dies that early fails the check, and its tool never starts. A server
  that dies at any later point has the kernel kill the tool, even by SIGKILL. So no tool the
  server started outlives it. This holds on Linux, where `setpriv` and `/bin/sh` exist; elsewhere,
  as on a developer's Mac, tools start directly. The signal follows the thread that spawned the
  tool, which is Node's main thread and lives as long as the server. The image ships `setpriv`,
  and the NixOS module puts util-linux on the service's path. Its system call filter allows
  `capset`, which `setpriv` calls to re-apply the process's capabilities; the unit has none, so
  this grants nothing. The module also keeps systemd's default control-group kill. Checking a
  recorded process id and then signalling it was rejected: the id can be reused between the check
  and the signal.
- A yield or a release spends at most 2 seconds keeping the run's init segment, then stops
  without it. The player's next request then starts a new run.
- A new encoder waits at most 10 seconds for the encoders whose places it took. Past that, a
  start fails with capacity reached, and a seek or a resume fails as not ready while the session
  stays.
- A guest whose own session already holds a slot fits sooner, so it is seated ahead of older
  waiters that do not fit yet.
- A guest waits up to 20 seconds to start a stream, then fails with capacity reached. A guest
  resuming a stream waits up to 30 seconds, and no longer than its request does. Then its segment
  request fails as not ready, and the session stays for the player's retry.
- When household streams fill the limit, another household stream is refused at once, a household
  resume ends its session, and guests wait.
- On old movies every stream is a household stream. On the core the server reads
  `sessionStatus.guest` for the ticket's session when it admits the ticket, and a guest's streams
  take the `guest` audience in the limit.
- Original media stays read-only to the server.

## Pools on the core (amended 2026-11-10)

`core/core-jobs.ts` runs the pools above on the core's worker protocol (ADR 0012): each pool
watches `core/jobs/worker:waiting` for its kinds and claims while it has a free local slot, renews
its leases with `report` every 15 seconds, and settles with `finish`. A lease-checked call that
answers canceled or lost stops the job and settles nothing. The `movies` and `movies.background`
pools claim only while `core/scans:domains` answers that movies has a library (ADR 0024); the
`server` pool always claims. Music's pool came with its port (amended 2026-11-13, above).

Jellyfin and Plex imports, old movies' `migration` kind in the `movies` pool, run on the core in a
pool of their own, `movies.import`, cap 1, which always claims (amended 2026-11-10): an import adds
the libraries it needs (ADR 0012), so on an empty install it must run before movies has one. Its
own pool also keeps a long import from holding a slot that scans and metadata need.
