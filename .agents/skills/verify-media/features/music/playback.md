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
- `play-sleep` stops the music after some minutes, or at the end of the song or the album.
- `play-cli` reads the queue and the history from the terminal.
- `play-listens` reads how each start ended from the listening log, a closed tab's too.
- `play-diagnostics` reads one start of a song as a timeline, the player's reports beside the
  stream's log lines: startup, stalls, engine errors, the fallback to HTML audio or a transcode,
  ticket renewals, and a song the player gave up on.
- `play-ios` plays an album in the music iOS app.

## How to get to it (user POV)

- Desktop web: `Albums` in the Library sidebar, an album, then its `Play` button or Enter
  (Shift+Enter shuffles). `Settings → Playback` sets streaming quality (`Lossless`/`High`/
  `Data saver`) and lists every key.
- Phone web: the button `Show sidebar`, `Albums`, an album, then `Play`. The unified player bar
  (`region=Player`) holds `Open Now Playing`, transport controls, `Queue`, `Sleep timer`, and
  `Play on another device`.
- The player bar's `Play`/`Pause`, `Previous`/`Next`, `Seek`, `Shuffle`, `Repeat`, `Volume`, and
  `Open Now Playing` buttons, or the keys Space, `[`, `]`, `s`, and `f`. The bar shows no file
  format; the `FORMAT` column of `Songs`, `Liked songs`, and playlists (at wide desktop `xl`
  widths), and a song's `File info`, do.
- `Sleep timer` in the player bar (desktop and phone alike, icon-only) and in Now Playing (as a
  pill showing the countdown when active); on iOS, in Now Playing's `More` sheet.
- Terminal: `lar music sleep get`, `lar music sleep set timed --minutes 20`, and `lar music sleep cancel`.
- Terminal: `lar music queue get`, `lar music queue list`, `lar music history list`,
  `lar music history listens`, `lar diagnostics sessions`, and
  `lar diagnostics playback <playback-id>` (members see their own sessions; owners and admins see
  everyone's).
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
- **Sleep timer.** With a song playing, run `$S browser --app music click --role button --name "Sleep
  timer" --in region=Player`. The dialog `Sleep timer` reads `Off` over `15 minutes` to `120 minutes`,
  the field `Custom minutes` with `Set`, `End of song`, and `End of album`. Click `End of song`: the
  button is pressed, `$S cli -- music sleep get` prints `"mode": "song"`, and the player pauses when the
  song ends (`$S browser --app music audio` prints `"playing":false`) and starts no other. `$S cli --
  music sleep set timed --minutes 20` marks the player bar's `Sleep timer` button `[pressed]`
  (icon-only) and shows the countdown (`19:59` / `20:00`) inside the `Sleep timer` popover and on
  Now Playing's `Sleep timer` pill button. The timer belongs to the person, so it follows the music
  to another device ([Connect](./connect.md)). Turn it off with `$S cli -- music sleep cancel`.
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
- **Diagnostics under faults.** [Fault injection](../../references/fault-injection.md) has the
  recipes for a song whose stream fails or stalls: how to break it, and the timeline, the player
  bar, and the recovery each fault should show.
- **Phone and Now Playing.** Run `$S browser --app music sign-in --page music-phone --device "iPhone 15" --dark`
  and `$S browser --app music open /albums --page music-phone`, then the album and play steps
  with `--page music-phone`. The phone player bar (`region=Player`) holds the button
  `Open Now Playing` (beside the song title button and transport controls). Run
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
- The CLI has no pause, resume, or next of its own; it controls a device through Connect
  (`lar auth targets control`, [Connect](./connect.md)).
