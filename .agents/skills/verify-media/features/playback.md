# Playback

A user plays a movie or an episode and the video really plays: the browser plays the original file
when it can (direct play), and otherwise an HLS stream that the media service makes on demand,
with only the audio transcoded, the file remuxed, or the whole video transcoded. A title with
progress offers to resume where the person stopped.

## Sub-features

- `play-direct` plays an MP4 that the browser can decode as the original file.
- `play-hls-audio` plays Sintel's MKV as HLS with its AC3 5.1 audio transcoded.
- `play-transcode` plays Caminandes' VP8 and Vorbis episodes as HLS with the video transcoded.
- `play-hdr` plays Sol Levante's two HDR10 versions, 4K HEVC and 1080p AV1, tone mapped to SDR
  for a browser on an SDR screen.
- `play-resume` resumes a half-watched title from Continue watching.
- `play-controls` pauses, seeks, and leaves the player.
- `play-ios` plays a title in the iOS app.
- `play-auto-fit` answers a player on Auto that stood still with a stream that fits its
  connection.

## How to get to it (user POV)

- Desktop and phone web: a title's page, then `Play` (`Play S1:E1` on a show), or the featured
  title's `Play` on Home.
- A `Resume …` card in the `Continue watching for <username>` row on Home.
- The player at `/watch/<id>`: `Pause`/`Play`, `Back 10 seconds`, `Forward 10 seconds`, the `Seek`
  slider, `Audio, subtitles, and quality`, `Watch together`, `Full screen`, and `Back to details`.
- Terminal: `lar movies play start --title-id <id>` takes a play ticket on the core, and
  `lar movies stream <title>` prints a stream URL for mpv or VLC.
- iOS app: a title, then `Play`.

## Driving it with verify-media

Preconditions:

- `$S doctor` passes, and the side holds the demo library and the seed.

- **Direct play.** Run `$S browser open /`,
  `$S browser click --role link --name "New Big Buck Bunny" --in region="Recently added"`, then
  `$S browser click --role link --name Play --exact --in main` and
  `$S browser wait-video --past 3`. It prints `"playing":true`, `"source":"file"`,
  `"size":"640x360"`, and `"requests":{"direct":1,"hls":0}`. Then
  `$S logs 200 | grep Stream.started | tail -1` shows `"mode":"direct"`.
- **HLS, audio transcoded.** Open Sintel (`$S browser open /movies`, then
  `$S browser click --role link --name "Sintel 2010" --in main`), click `Play` as above, and run
  `$S browser wait-video --past 4 --timeout 60000`. It prints `"source":"mse"`,
  `"size":"1920x818"`, and HLS requests above zero. The log shows `"mode":"audio-transcode"`.
- **HLS, video transcoded.** Open Caminandes from `/shows`, run
  `$S browser click --role link --name "Play S1:E1" --in main` and
  `$S browser wait-video --past 4 --timeout 90000`. It prints `"source":"mse"` and
  `"size":"1365x720"`. The log shows `"mode":"transcode-software"`.
- **HDR10, tone mapped.** Open Sol Levante at `/title/<id>`, its id from
  `$S cli -- movies titles search --query levante`. It reads `2020 PG-13 4m 4K HDR10 HEVC EAC3
  5.1`, and `$S browser click --role button --name Version --in main` opens the menu `Version`
  with `4K HDR10` checked and `1080p HDR10 AV1`. Click `Play` as above and run
  `$S browser wait-video --past 2 --timeout 120000`: `"source":"mse"`, `"size":"1920x1080"`, and
  the log shows `"mode":"transcode-software"`. Its Stream info reads `Video`
  `HEVC 10-bit · 4K · HDR10 → H.264 · 1080p · SDR` and `Stages` `Decode · CPU Scale · CPU Tone
  map · CPU Encode · CPU`. Back on the title, pick
  `$S browser click --role menuitemradio --name "1080p HDR10 AV1"` from `Version` and play it:
  `AV1 10-bit · 1080p · HDR10 → H.264 · 1080p · SDR`, with the same stages. This Chromium has no
  HEVC and an SDR screen, so both versions reach it as SDR; keeping HDR for an HDR screen is
  in [hardware-transcoding.md](hardware-transcoding.md).
- **Resume.** As Aiko: `$S browser sign-in --page aiko --username aiko`, then
  `$S browser click --page aiko --role link --name "Resume Elephants Dream" --in region="Continue watching for aiko"`.
  The player asks `Welcome back, aiko` with `5:29 / 10:58`. Run
  `$S browser click --page aiko --role button --name "Resume from"` and
  `$S browser wait-video --page aiko --past 331`. Seconds start above 329; the log shows
  `"mode":"remux"`.
- **Pause.** Run `$S browser hover --testid player-video`, then
  `$S browser click --role button --name Pause --exact`. `$S browser video` prints
  `"playing":false`, and its seconds stay put on a second read.
- **Leave.** Run `$S browser hover --testid player-video` and
  `$S browser click --role button --name "Back to details"`. The title's page shows the links
  `Resume <time>` and `Play from start` instead of `Play`.
- **CLI.** Run `$S cli -- movies play start --title-id <id>` with Big Buck Bunny's id from
  `$S cli -- movies titles search --query "Big Buck Bunny"`. It prints the file,
  `resumePositionMs`, and a `ticket` for the media service.
- **iOS.** After `$S ios up`, Home features Pioneer One. Run `$S ios tap --label "Play S1:E1"` and
  wait a few seconds. The player hides its controls, so `$S ios tap -x 400 -y 200` (landscape)
  shows them; `$S ios describe | grep 'Playback position'` prints `Playback position = 0:20 of
  31:36`, and a second read a few seconds later prints a later time. The log shows
  `"mode":"direct"`. Close the player with `$S ios tap --label Close` while the controls show.
  Record with `$S ios record start <path.mp4>` and `$S ios record stop`.
- **Auto fits the connection.** The CLI drives it as a player on a slow link, with no app:
  `$S cli -- movies stream "Sol Levante" --version "4K HDR10" --client hdr --auto --from 0`
  answers the 4K copy (`"mode":"audio-transcode"`) with `"connection":{"limit":null,...}`, as
  nothing is learned yet. Fetch its parts in order, each whole before the next, at a throttle,
  such as `curl -s -o /dev/null --limit-rate 600000 "<dir>/0.m4s?ticket=<ticket>"`, for
  `init.mp4`, `0.m4s`, and `1.m4s`, then ask for `2.m4s` with `--max-time 3`, as a player that
  stalls on it. `$S cli -- movies stream --stalled "<url>" --client hdr --from 0` (repeat any
  `--max-height`) then answers an encode whose `connection.estimate` is near the throttle in bits
  per second (600000 bytes a second is 4.8 Mb/s) and whose `connection.limit` is 0.7 of it. On a
  `--hardware qsv` side that was 1080p HEVC HDR10 for 1400000 and 480 lines for 600000; the CPU
  encodes H.264 at fewer lines. `$S logs 500 | grep connection_fit` shows the demand, speed, and
  limit. Fetched at the same throttle, the new stream's first 20 seconds arrived in 7 to 10
  seconds. Stop it with `POST /api/playback/stop` (`{"token": <ticket>, "streamId":
  <streamId>}`). Segments asked for in parallel (warm `0.m4s` to `2.m4s`, then ask for them again
  200 ms apart with `--limit-rate 100000` and stall while they arrive) give the copy no
  `estimate`, and the limit is 0.6 of its demand; the encode's smaller first segments fit in the
  socket buffers, so the service can miss the overlap there and read the segment still arriving
  as the speed. A `--stalled` on a stream whose latest request still waited on the encoder
  changes nothing.
- **Proof.** Record with `$S browser record-start --path captures/verify/<run>/after/playback/sintel.mp4`
  before the first click and `$S browser record-stop` after `wait-video`. Take the still with
  `$S browser screenshot --path captures/verify/<run>/after/playback/player.png` while the
  controls show.

## Gotchas

- While the video plays, the player hides its controls, and the video element takes clicks.
  Hover `--testid player-video` before each control click, or the click times out on
  `<video> intercepts pointer events`.
- `wait-video` reads the page's own media elements. `"elements":0` means the page has no player:
  it's still on the title page, or `Play` was a link that hasn't loaded.
- A `Continue watching` card for a movie with progress can open on `Welcome back, <username>`
  instead of playing. Pick `Resume from …` or `Start from beginning` first. The title page's
  `Resume <time>` link plays at once.
- The first HLS request runs ffmpeg; Caminandes takes a few seconds before `currentTime` moves.
  Give `wait-video` a timeout of a minute or more.
- `HardwareAcceleration.unavailable` warnings in `$S logs` are expected on a host without a GPU;
  the service falls back to `transcode-software`.
- Playback changes the person's progress, so later recipes see
  `Resume` on that title.
- On iOS, the Continue Watching cards past the screen edge can't be tapped until the row is swiped
  (`$S ios swipe 350 729 80 729`), and the posters in `Recently Added` and the Search rows have no
  accessibility labels, so reach a title through Home's featured title or Continue Watching.
