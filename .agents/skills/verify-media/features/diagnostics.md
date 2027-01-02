# Diagnostics

A person finds out why playback went the way it did. The player's `Stream info` panel says how the
stream in front of them plays, and the `lar` CLI reads the media service's retained log: `logs`
for the records themselves, `diagnostics sessions` for the playback sessions the log mentions, and
`diagnostics playback` for one session's timeline, with what the server did and what the player
reported side by side.

## Sub-features

- `stream-info` shows the playing stream's mode, video, audio, container, and bitrate in the
  player, and for a transcode where each stage runs and any change of its chain after a failure.
- `diag-sessions` lists playback sessions, newest first: everyone's for an owner or admin, a
  member's own for a member.
- `diag-playback` prints one session's timeline: the stream's start and why it ended, the player's
  startup, stalls, errors, and recoveries, and what evidence is missing. A music playback id
  prints its song start the same way, every playback of that start joined
  ([Music playback](./music/playback.md), `play-diagnostics`).
- `diag-device` prints a person's own music devices' Connect and Jam decisions (`POST /api/device-events`),
  even for owners and admins.
- `logs-read` prints the retained log, filtered by time, level, session, stream, text, or slowness.
- `logs-follow` keeps printing new records.
- `diag-access` refuses a member the log, and hides other people's sessions from them.
- `app-events` writes each iOS app's launches, screen opens, and unexpected errors to the log as
  `App.launched`, `App.screenOpened`, and `Client.error`; [App timings](../references/app-timings.md)
  covers `ios timings` and [Errors in the iOS apps](../references/fault-injection.md#errors-in-the-ios-apps)
  covers `ios force-error`.
- `web-errors` writes the movies, music, and account web apps' unexpected errors to the log as
  `Client.error` with `app`, as a signed-in person; a page that isn't signed in writes nothing.

## How to get to it (user POV)

- Movies web (desktop): the player's `Stream info` button in the top bar, the `i` shortcut, or
  `Stream info` in the command menu. Phone layouts do not show `Stream info`.
- Terminal: `lar diagnostics sessions`, `lar diagnostics playback <session-id|playback-id>`,
  `lar diagnostics device`, and for owners and admins `lar logs`.

## Driving it with verify-media

Preconditions:

- `$S doctor` passes, and the side holds the demo library and the seed.
- A playback session in the log: as Lucía, play Sintel as in [Playback](./playback.md)
  (`wait-video --past 4`), then leave with `hover --testid player-video` and
  `click --role button --name "Back to details"`, which ends the stream.

- **Stream info.** While Sintel plays, run `$S browser hover --testid player-video` and
  `$S browser click --role button --name "Stream info"`. The region `Stream info` holds the status
  `Playback mode` (`Direct`, `Remux`, or `Transcode`, showing the active rung alone; `audio-transcode`
  reads `Remux`) and the terms `Video` (`H.264 · 818p · SDR`), `Audio` (`AAC 2.0 · converted`, with
  `<N> kb/s` when the source carries an audio bitrate), `Container` (`MKV → HLS fMP4`), and
  `Bitrate`. A multi-version title adds `Version`, an Auto stream after a stall adds `Connection`,
  a transcode adds `Stages`, one line per stage with where it ran (`Decode · QSV`, `Move · QSV → CPU`,
  `Encode · CPU`), and after a failure `Changed` (`21:04 · probe failed too · tonemap.qsv`). `Close
  stream info` closes it.
- **Sessions.** `$S cli -- diagnostics sessions` prints a JSON list, newest first; the first entry
  has a `sessionId`, Lucía's `userId`, `"platform": "web"`, and `"warnings": 0`. `--human` prints
  one line per session.
- **Timeline.** `$S cli -- diagnostics playback <sessionId>` prints `counts` (`"streams": 1`, no
  stalls or failed requests), `drift` (`not-measured` for a play under 10 seconds), and `entries`:
  `stream-started` with `HLS stream started (audio-transcode)`, `player-attached`, `startup` with
  the time to the first frame, and `stream-ended` with `Stream ended: stopped, the player stopped
  it`. `--human` prints the same as a dated summary and one line per entry.
- **Log.** `$S cli -- logs --since 10m --limit 3` prints one JSON object: `records`, the last
  three, oldest first, then `truncated` (`true` when more match) and `unavailableSince`. `--human`
  prints them as `<time> <level> <message> key=value…`, after the note `Older records may match
  too` when more match. `--session-id <sessionId>` keeps that
  session's records, from `Stream.started` to `Stream.ended`; `--grep Stream.started` keeps
  records with that text; `--slow 200ms` keeps timed records at least that long; `--level warn`
  prints `{"records": [], "truncated": false, "unavailableSince": null}` on a clean run, and empty
  stdout with `--human`.
- **Device events.** `$S cli -- diagnostics device --since 1h --human` prints the caller's own
  music devices' Connect and Jam decisions (`--device-id <id>` filters to one device).
- **Follow.** Run `timeout 40 $S cli -- logs --follow --since 1s` in the background, with its
  output in a file, and meanwhile play a title past 4 seconds and leave it: the file gains that
  play's `Player.startup_ended` and `Stream.ended` records, one JSON object per line, as they are
  logged, and the command
  exits 124 when its time is up. Give it the whole play and ten seconds more, since the player's
  records arrive late.
- **Access.** `$S cli --as mateo -- logs --since 10m --limit 1` prints one record in `records`,
  since Mateo is an admin. `$S cli --as aiko -- logs --limit 2` exits 4 with `Only an owner or an admin may do
  this`. `$S cli --as aiko -- diagnostics sessions` prints `[]` until Aiko plays something, and
  `$S cli --as aiko -- diagnostics playback <Lucía's sessionId>` exits 5 with `No playback records
  for session …`, as does a session id that doesn't exist.
- **Web errors.** `$S browser --app music eval --js "setTimeout(() => { throw new Error('x') }); 0"`
  on the signed-in `music` page, then `$S cli -- logs --grep Client.error --human` prints a line
  with `platform=web app=music kind=uncaught route=/music/… errorMessage=x` (single-word values
  print unquoted; strings with spaces or quotes are quoted); a
  `Promise.reject(new Error('y'))` gives `kind=unhandled-rejection`. On an account page signed in
  with `$S browser --app account --page mateo sign-in --username mateo --password password123`,
  the line says `app=account`, and after `open "/invite#<secret>"` its `route` is `/invite`, with
  no secret anywhere in the line. An account page that isn't signed in, such as `/` on a new page,
  writes nothing.
- **Proof.** Save `$S cli -- diagnostics playback <sessionId> --human` to
  `captures/verify/<run>/after/diagnostics/playback.txt`, and take
  `$S browser screenshot --path captures/verify/<run>/after/diagnostics/stream-info.png` with the
  panel open.

## Gotchas

- The commands read the log over the network, as the person's CLI session, so they run from the
  host through `$S cli` like any other command.
- Both `diagnostics` and `logs` print JSON by default and human-readable lines when `--human` is
  given (`logs --follow` prints one JSON record per line by default).
- A session shows once the media service has logged it. The player's own records arrive a few
  seconds after they happen, in batches.
- `$S logs` is the container's whole output, Convex's included. `$S cli -- logs` is the media
  service's retained log alone.
- A session id is not a secret, but a log line can carry a file's name and a person's id. Keep
  whole logs out of a PR.
