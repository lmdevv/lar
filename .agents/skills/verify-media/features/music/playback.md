# Playback

A user plays an album, pauses, resumes, and skips, and the music really plays: audio advances in
the browser or on the phone, and the player bar and Now Playing follow. The queue is the
person's, so the CLI reads the queue the browser started, and each song heard for half its
length or 30 seconds, whichever is shorter, lands in their history. Every start, early skips
included, lands in their listening log once it ends, with the time heard and how it ended.

## Sub-features

- `play-album` starts an album from its page.
- `play-pause` pauses and resumes from the player bar.
- `play-next` skips to the next song.
- `play-now-playing` opens Now Playing from the player bar.
- `play-cli` reads the queue and the history from the terminal.
- `play-listens` reads how each start ended from the listening log, a closed tab's too.
- `play-diagnostics` reads one start of a song as a timeline, the player's reports beside the
  stream's log lines: startup, stalls, engine errors, the fallback to HTML audio or a transcode,
  ticket renewals, and a song the player gave up on.
- `play-ios` plays an album in the music iOS app.

## How to get to it (user POV)

- Desktop web: `Albums` in the Library sidebar, an album, then its `Play` button or Enter
  (Shift+Enter shuffles). Settings → Playback lists every key.
- Phone web: the `Library` tab, an album, then `Play`. The mini player opens Now Playing.
- The player bar's `Play`/`Pause`, `Next`, and `Open Now Playing` buttons, or the keys Space, `]`,
  and `f`. The bar shows no file format; the `FORMAT` column of `Songs` and a playlist's table, and
  a song's `File info`, do.
- Terminal: `lar music queue get`, `lar music queue list`, `lar music history list`, and
  `lar music history listens`; for owners and admins, `lar diagnostics sessions` and
  `lar diagnostics playback <playback-id>`.
- iOS app: the Library tab, an album, then `Play`.

## Driving it with verify-media

Preconditions:

- `$S doctor` passes, and the side holds the demo library.

- **Open the album.** Run `$S browser --app music open /albums`, then
  `$S browser --app music click --role link --name "Vienna Blue" --in main --nth 0` and
  `$S browser --app music wait --role heading --name "Vienna Blue"`.
- **Play.** Run `$S browser --app music click --role button --name Play --exact --in main --nth 0`.
  Then `$S browser --app music wait-audio --past 2` prints `"playing":true` with seconds above 2.
  The player bar shows `Wanderer`.
- **Pause.** Run `$S browser --app music click --role button --name Pause --exact --in region=Player`.
  Then `$S browser --app music audio` prints `"playing":false`, and the bar's button reads `Play`.
- **Next.** Resume with `$S browser --app music click --role button --name Play --exact --in region=Player`,
  then run `$S browser --app music click --role button --name Next --exact --in region=Player` and
  `$S browser --app music wait-audio --advance 1`. The player bar shows `Doppelgänger`.
- **CLI.** `$S cli -- music queue get` shows `"count": 7` and the entry playing as `current`,
  and `$S cli -- music queue list` lists the album's songs, the one whose `itemId` is `current`
  being `Doppelgänger`. `$S cli -- music history list` doesn't list `Wanderer`, skipped after a
  few seconds. After `$S browser --app music wait-audio --advance 31` it lists `Doppelgänger`
  first.
- **Listening log.** `$S cli -- music history listens --limit 10` lists each start newest first
  with `heardMs` and `end`. On Prisma, `Zwetschge` (2:00) is the shortest song: hover its row
  (`hover --role row --name "8 Play Zwetschge" --in main`) to show `Play Zwetschge`, play it, and
  `wait --role button --name "Crunch Me Beautiful" --exact --in region=Player --timeout 170000`.
  It lists as `finished` with about 120,700 ms heard; a `Next` 2 seconds into the next song lists
  it as `skipped` with about 2,000. A closed tab's song lists as `stopped` with what was heard at
  its last 5-second keep, once a later tab of the same browser comes up: open a tab with
  `open /albums --page music-2 --tab-of music` and wait for its `Albums` heading before
  `close-page --page music`, then open another with `--tab-of music-2`.
- **Diagnostics.** After the play step, pause, wait 10 seconds (the player sends its reports in
  batches), then `$S cli -- diagnostics sessions --human` lists the start's playback id first.
  `$S cli -- diagnostics playback <id> --human` prints `Song start <id> (web)` and three lines:
  `player-attached` (`mse on web, audio-transcode`), the server's `stream-started`
  (`Stream requested: fmp4-aac`), and `startup` (`Started playing after … ms`). A song the player
  reached by itself at the end of the last one has only its `stream-started` line.
- **Diagnostics under faults.** Put the ffmpeg wrapper of [ffmpeg faults](#ffmpeg-faults) in front
  of the side's ffmpeg, then play a song of another album each time, so the queue's next song is
  not one you broke:
  - `fail` on `Drifting_Cargo`, then the `Frightening Freighters EP` album's `Play`: the timeline
    joins two playbacks, `#1` and `#2`: `request-failed` (`Transcode to fmp4-flac failed;
    answered 502`), `player-error` (`mse fatal error unsupported: The stream answered 502`),
    `recovery` (`Recovery: html-audio`), then `#2`'s `Stream requested: original (bytes=0-)` and
    `startup`. Either playback id prints the same timeline.
  - `stall` on `wrist_watch`, then the `translations ep` album's `Play`: the audio stops near 0:07
    for about 7 seconds, and the timeline has `buffering-started` and `buffering-ended`
    (`Stalled 6.8 s, then playing again`).
  - `fail` on a song the browser can't play as stored, such as a WMA: write one into the side's
    fixtures folder (`ffmpeg -f lavfi -i sine=duration=40 -ac 2 -c:a wmav2 -metadata
    title="Fault Probe" <state>/fixtures/faults/fault-probe.wma`, `chmod -R a+rX`), add
    `/media/verify-fixtures/faults` as a Music library as in [Music library](./library.md), and
    play it from `/search`. The player bar says `Couldn't play this song`, and the timeline ends
    with `unplayable` (`Gave up on the song: every way the player tried to play the song
    failed`).

  `$S cli --as mateo` reads the same timelines as an admin; `$S cli --as aiko` exits 5 with `No
  playback records`. A ticket renewal needs a ticket that runs out while the song plays, which
  takes hours, so the player tests cover it.
- **Phone and Now Playing.** Run `$S browser --app music sign-in --page music-phone --device "iPhone 15" --dark`
  and `$S browser --app music open /albums --page music-phone`, then the album and play steps
  with `--page music-phone`. The mini player is the button `Open Now Playing: <song>`. Then
  `$S browser --app music click --page music-phone --role button --name "Open Now Playing"` and
  `$S browser --app music wait --page music-phone --role dialog --name "Now Playing"`.
- **iOS.** Run `$S ios up --app music`, which signs in as Lucía, or, in a T3 thread,
  `$S ios up --app music --udid <id> --no-sign-in` on the simulator T3's device tools opened, then
  open the printed link and sign in there (`Connect to your server`, the side's address, then
  `Username`, `Password`, and `Sign in`; answer `Not Now` to `Save Password?`). Tap the `Library`
  tab, `Albums`, `Vienna Blue, Doc & Lena Selyanina`, then the album's `Play` (`$S ios find Play`
  prints its point, for `ios tap -x X -y Y`). The mini player reads
  `Now playing: Wanderer, Doc & Lena Selyanina` with a `Pause` button; tapping it opens Now
  Playing, where the `Position` time advances. Check that `AirPlay` and `This iPhone` are visible.
  Tap `More` beside the title to find `Start a Jam`.
- **Proof.** Record the journey with `$S browser --app music record-start --page music-phone --show-actions --path
  captures/verify/<run>/after/music/playback/phone.mp4` before the first step, and
  `$S browser --app music close-page --page music-phone` at the end. Take stills with
  `$S browser --app music screenshot --path captures/verify/<run>/after/music/playback/album.png` and
  `$S browser --app music snapshot --in region=Player --path captures/verify/<run>/after/music/playback/player.aria.txt`.

## ffmpeg faults

The wrapper is a shell script at `/run/verify-fault/ffmpeg` in the side's container, owned by
`lar`, with `FFMPEG_PATH=/run/verify-fault/ffmpeg` appended to `/run/lar/media.env` and the
media service restarted (`/command/s6-svc -r /run/service/media`, then wait for `/api/health`).
`/run/verify-fault/mode` holds a mode on its first line and a piece of a source path on its
second; an empty file, or a run whose arguments name no such path, goes straight to
`/usr/bin/ffmpeg` with `exec`.

- `fail` prints `verify-fault: injected ffmpeg failure` and exits 1 before the first byte.
- `stall` adds `-readrate 1 -readrate_initial_burst 4` before each `-i`, runs ffmpeg in the
  background with `pipe:3` inherited, stops it with `SIGSTOP` 6 seconds in, and continues it 8
  seconds later. It forwards `SIGTERM` so the service can still end the run.

Each matched run appends a line to `/run/verify-fault/runs.log`. Empty the mode file when you're
done; `$S down` removes the container with all of it.

## Gotchas

- `--exact` matters on `Play`: without it the locator also matches buttons such as `Play Dawn`
  and fails as ambiguous.
- The album page has a `Play` button in the header, and each row has a `Play <title>` button.
  Scope it with `--exact --in main --nth 0` for the album's own button.
- The queue is the person's, but whether a page plays and where in the song is the page's own.
- History records a song once it was heard for half its length or 30 seconds, whichever is
  shorter. A pause or a seek adds nothing, and a history check right after `Play` finds nothing
  new.
- A song row's `Play <title>` button shows only while the row is hovered: `hover` the row first.
- `close-page` on a page with no other tab closes its whole context, local storage included, so
  the starts that tab kept are gone. Close a tab with another tab of it open, as above.
- A tab that comes up after another closed takes what that tab kept, even when it was opened
  first: its player starts a moment after `open` returns.
- A start's `startedAt` and `endedAt` are when it played on the server's clock, whenever its call
  landed: the player sends its offset from the server's clock, measured with `core.server.time`
  just before the send. To check one sent through an outage, note when the song played, cut the
  server, end the song, restore it, and compare the row with that time, not with when it landed.
- The before side holds its own playback. Run the same steps on both sides before you compare.
- `audio` reads only the page's own media elements.
- An iOS app that kept a session to an earlier stack's server, with downloads from it, opens on
  Home offline and never offers another server. Uninstall it before `ios up` installs it again:
  it then opens on `Your server is out of reach.`, whose `Server address` goes back to Welcome.
- On iOS, an album in the grid's last row sits under the mini player and the tab bar, and a tap
  on its label opens Now Playing instead. Swipe the grid up first (`$S ios swipe 200 600 200
  300`). With a mini player on screen, `Play` names its button and the album's: tap the album's
  by point.
- The player sends its reports every 10 seconds, and when the tab hides or the app leaves the
  foreground, so a timeline read straight after a play lacks the player's lines.
- A transcode the server already has in its cache never runs ffmpeg again: pick a song nobody
  played on the side before you put a fault on it.
- The CLI has no pause, resume, or next of its own; it controls a device through Connect
  (`lar auth targets control`, [Connect](./connect.md)).
