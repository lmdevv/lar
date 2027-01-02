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
- `play-speed` plays from 0.5× to 2×, for this title only.
- `play-shortcuts` does all of it from the keyboard.
- `play-sleep` stops playback after a preset or a time of the person's own.
- `play-segments` offers to skip an intro, recap, preview, or the credits, with an undo, and lets an
  editor change where they start and end.
- `play-subtitles` picks a subtitle, its delay, and how it looks.
- `play-burn-in` draws a subtitle into the video, by choice or because an image subtitle needs it.
- `play-find-subtitles` finds a subtitle online and adds it, for people who may edit the title.
- `play-playlist` plays a playlist of movies and episodes in its order.
- `play-ios` plays a title in the iOS app.
- `play-auto-fit` answers a player on Auto that stood still with a stream that fits its
  connection. The iOS and web apps on Auto restart a stream that stood still for 8 seconds in all
  within 16 seconds of playing, or 12 at once while loading, and report it as stalled. They wait
  the off-Auto limits instead (15 seconds, 30 while loading, doubling per restart) for an encode
  where the player cannot see the service answer (iOS, Safari's own HLS) and after a stall that
  brought back the same stream. Time hls.js waits for the service to start answering, up to 30
  seconds of a negotiation in flight, and a gap between checks (a hidden page, a suspended app)
  count for nothing. The quality menu names what Auto chose (`Auto · 720p`); web stream info adds
  a `Connection` row.

## How to get to it (user POV)

- Desktop and phone web: a title's page, then `Play` (`Play S1:E1` on a show), or the featured
  title's `Play` on Home.
- A `Resume …` card in the `Continue watching for <username>` row on Home.
- The player at `/watch/<id>`: `Pause`/`Play`, `Back 10 seconds`, `Forward 10 seconds`, the `Seek`
  slider, `Audio, subtitles, and quality`, `Watch together`, `Full screen`, and `Back to details`.
- The keys, with focus outside a field: Space or `k`, `j` and `l` for 10 seconds, the arrows for 5
  seconds and volume, `f`, `p` picture-in-picture, `m`, `v` speed, `c` tracks, Shift+C subtitles,
  `g` and `h` subtitle delay, `b` chapters, `e` episodes, `Control+]` next episode or playlist
  item, `s` skip or sleep timer, `u` undo a skip, Shift+S sleep timer, `x` segments, `w` watch
  together, `d` cast, `i` stream info, and Escape (opens `"Leave playback?"`).
- `/playlists`, from the `Playlists` link on My List, and in the iOS app under You.
- A title page's `Find subtitles`, and a show page's `Review segments`, for people who may edit it.
- Terminal: `lar movies playlists list`, `lar movies playlists items <playlist-id>`,
  `lar movies segments get <file-id>`, and `lar movies files subtitles <file-id>`.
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
- **Speed.** Hover the player and click `--role button --name "Playback speed"`, then
  `--role menuitemradio --name "1.5×"`: `$S browser eval --js 'document.querySelector("video").playbackRate'`
  prints `1.5`. The next title starts at 1 again.
- **Shortcuts.** With the video playing, `$S browser press --key j` takes 10 seconds off what
  `$S browser video` prints, `press --key k` stops it, and `press --key "Shift+C"` turns a subtitle on
  and off. A menu that is open takes the keys: close it with Escape first.
- **Sleep timer.** `$S browser press --key "Shift+S"` opens the menu `Sleep timer` with `15 minutes` to
  `2 hours` and `Custom…`, whose dialog `Custom sleep timer` has `Hours` and `Minutes`. Once one is
  set, the button's name holds the time left, such as `Sleep timer, 14:59 left`.
- **Skip a segment.** Lucía may edit, so she can make one. Play Caminandes' first episode, pause, and
  `$S browser press --key x`: the dialog `Edit segments` opens. Click `Add segment`, `fill --label Start
  --exact --value 6`, `fill --label End --exact --value 20`, `Save segment`, then `Close segment editor`.
  Play on: at 0:06 the button `Skip intro` shows. Click it or press `s`: `$S browser video` prints
  about 20 seconds and the button reads `Undo`, which goes back (or `u`). `Set start here` and `Set end
  here` take the playhead's time, and `Remove` in the editor takes a segment away. The show's page then
  lists it under `Review segments`, in the dialog `Season 1 segments`, as `Intro for episode 1, 00:06 –
  00:20`. Aiko, who only views, has no `Edit segments`.
- **Credits.** In Sintel, `$S browser press --key b` and click `Chapter 08 12:24`. At 12:27 the region
  `Credits` offers `Watch credits`.
- **Subtitles and their look.** `$S browser press --key c` opens the dialog
  `Audio, subtitles, and quality`; click `--in radiogroup=Subtitles --role radio --name English`.
  Under `Subtitle delay`, `Earlier` and `Later` turn on (`Reset` stays disabled until the delay
  moves off `0.0`). `Appearance` lists `Size`, `Color`, and `Backdrop`; pick `Yellow` with a cue
  on screen and screenshot the player, then `Back to tracks`. The look is the person's, on every
  device.
- **Burn in.** In the same dialog click `Burn subtitles into video`. The player starts a stream with
  the video transcoded (`$S logs | grep Stream.started` shows `transcode` in its `mode`), the button is
  pressed, and the delay group carries the screen-reader note `Burned into the video. Appearance
  and delay are fixed.` Click `Burn subtitles into video` again to go back. An image subtitle, such
  as the DVD one of the Feature Test's `Multi-Audio and Subtitles` version, is burned in without
  asking: its desktop icon button's accessible name is
  `Burned into video · required for image subtitles` (the mobile sheet chip shows `Burned · Image`).
- **Find subtitles.** On Sintel's page click `Find subtitles`. The dialog has the field `Language` and
  quick picks; click `--in "dialog=Find subtitles" --role button --name English --exact`, and within
  seconds it lists rows such as `sintel_en English Add`. Click one to save it: `$S cli -- movies files
  subtitles <file-id>` lists it, and the player offers it. The results come from OpenSubtitles through
  the internet. Aiko has no `Find subtitles`.
- **Playlist.** Open `/playlists` and click `New playlist`, `fill --label Name`, and `Create`. Click `Add
  videos`, `fill --label "Find a movie or show" --value Sintel`, and `Add Sintel`; for a show, `Browse
  <show>` lists its episodes. `Move entry 2 up` and `Remove entry 1` change the order. Click the entry's
  link in the list: the player's button reads `Next in playlist`, and plays the second entry. `Share`
  lists each person with `viewer` and `collaborator`, and `Share with household`: click
  `--name "viewer for aiko"`, and `$S cli --as aiko -- movies playlists list` lists it with `"access":
  "viewer"`, without `Add videos` on her page.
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
- **Auto fits the connection in the apps.** Throttle the side's own port, since stream URLs carry
  the side's `LAR_BASE_URL`: a proxy that caps the bytes per second of every answer and passes
  WebSocket upgrades and CONNECT tunnels through. For iOS, run `$S ios offline on`, start the proxy
  on another port in front of the side's, and forward the Mac's copy of the side's port to it
  (`ssh -N -R <port>:127.0.0.1:<proxy> darwin`); `$S ios offline off` after stopping that forward
  restores the side's own. For the web, drive a Chromium of your own with
  `--proxy-server=http://127.0.0.1:<proxy> --proxy-bypass-list=<-loopback>`, signed in before the
  throttle starts, since the account client loads slowly at a few megabits. Open Sol Levante's
  `4K HDR10` version on Auto (iOS: `$S ios open "/watch/<titleId>?fileId=<fileId>&start=beginning"`).
  On a `--hardware qsv` side the web app gets a 4K H.264 encode and the iOS simulator the 4K copy;
  at 1400000 bytes a second the web player renegotiated with `"connection":{"stalled":true}` at
  about 18 seconds and played 720p from 21, and at 600000 it renegotiated at 12 and played 480p
  from 15, the quality menu reading `Auto · 720p` or `Auto · 480p`. Unthrottled, nothing
  renegotiates. The simulator's path to the side is the ssh forward to the Mac, which can carry
  only a few megabits a second (measure it with `curl` of a segment on the Mac): over it the 4K
  copy showed no picture in 12 seconds, so the app renegotiated at 12 and played 720p from 25 to
  31, even unthrottled. Check that nothing renegotiates on iOS with a stream the forward carries,
  such as the `[movies] Feature Test` `HDR10 HEVC` version. The side's log held no startup or
  buffering records from the iOS app in those runs, so read its stalls from `$S ios record`. `$S logs 2000 | grep
  connection_fit` shows each stalled request's demand, speed, and limit.
- **Proof.** Record with `$S browser record-start --path captures/verify/<run>/after/playback/sintel.mp4`
  before the first click and `$S browser record-stop` after `wait-video`. Take the still with
  `$S browser screenshot --path captures/verify/<run>/after/playback/player.png` while the
  controls show.

## Gotchas

- `/watch/<id>?start=` takes `0` or `resume` and nothing else; another value shows `Something went
  wrong`. Reach a time with the `Seek` slider, a chapter, or the keys.
- A segment, a found subtitle, and a playlist stay on the side for later recipes. Remove them when the
  next one needs the baseline.
- While the video plays, the player hides its controls, and the video element takes clicks.
  Hover `--testid player-video` before each control click, or the click times out on
  `<video> intercepts pointer events`.
- `wait-video` reads the page's own media elements. `"elements":0` means the page has no player:
  it's still on the title page, or `Play` was a link that hasn't loaded.
- Both a `Continue watching` card and the title page's `Resume <time>` link open
  `Welcome back, <username>` whenever progress is 10 seconds or more. Pick `Resume from …` or
  `Start from beginning` first (`Play from start` passes `start=0` and plays at once).
- The first HLS request runs ffmpeg; Caminandes takes a few seconds before `currentTime` moves.
  Give `wait-video` a timeout of a minute or more.
- `TranscodeCapabilities.device` (`opened: false`) or `TranscodeCapabilities.refused` records in
  `$S logs` are expected on a host without a supported GPU; the service falls back to
  `transcode-software`.
- Playback changes the person's progress, so later recipes see
  `Resume` on that title.
- On iOS, the Continue Watching cards past the screen edge can't be tapped until the row is swiped
  (`$S ios swipe 350 729 80 729`).
