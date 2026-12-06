# Audio formats

A listener plays a song in any audio format the music scanner accepts: FLAC, MP3, AAC and ALAC in
MP4, AAC in ADTS, Vorbis, Opus, and FLAC in Ogg, PCM in WAV and AIFF, and WMA. Each song shows its
codec and length, plays with real audio, and Now Playing counts its time down. A browser gets FLAC
or AAC from the server for a song it can't play as stored.

## Sub-features

- `formats-scan` reads each format's codec, length, and tags.
- `formats-play` plays each format in the music web app, with Now Playing's elapsed and remaining
  times.
- `formats-cli` reads each format's codec and length from the terminal.

## How to get to it (user POV)

- The account client's Admin, Libraries: a library of kind `Music` over a folder of songs.
- Music web: `/search`, `Play <song>`, then the player bar's `Open Now Playing`.
- Terminal: `lar music library search <title>`.

## Driving it with verify-media

Preconditions:

- `$S doctor` passes, with `ok    /music is the music client`.
- A song in every format. The demo library holds only MP3 and FLAC, so run `$S formats-probe`,
  which writes the Formats album into the side's fixtures folder and prints
  `/media/verify-fixtures/formats`: one 30-second tone per format by `Verify Media`, titled with
  its format, such as `ALAC in MP4 (.m4a)`. Its table,
  `apps/media/src/music/testing/audio-formats.ts`, is the one music's unit tests read. Add that
  folder as a library of kind `Music` named `Formats`, as in [Music library](./library.md), and
  wait for its page to read `Scanned`.

- **Check.** `$S formats-check` opens a tab of its own beside the signed-in `music` page
  (`formats`, closed after), then reads each song from `$S cli -- music library search "<title>"`
  and plays it there, loading the tab afresh for each song so each starts a new player:
  `/search`, the title in `Search your library`, Enter on the button `Play <title>`,
  `wait-audio --advance 3`, and `Open Now Playing`. It prints a tab-separated row per format: the
  file, the stored `codec` and `durationMs`, the second the audio reached, Now Playing's elapsed
  and remaining times, the stream profiles the page asked the server for (`fmp4-flac`,
  `fmp4-aac`, `aac-320`, or `original`) with the audio element's source and length, and a
  verdict. It exits 1 when any row fails: no song by that title, a codec other than the table's,
  no length, audio that doesn't advance 3 seconds, `−0:00` remaining while it plays, or a gapless
  stream that failed so that HTML audio asked for the song again.
- **One by hand.** With `Open Now Playing` on a song, the `Now Playing` dialog shows two times
  beside the seek bar, such as `0:03` and `−0:26`.
- **Proof.** The check writes its rows to
  `captures/verify/<run>/<side>/music/formats/formats.tsv` and a Now Playing screenshot per format
  beside them, such as `04-alac.m4a.png`.

## Gotchas

- `FLAC in Ogg (.ogg)` has no tags as Lar reads it: music-metadata reads only the first Ogg page of
  a FLAC stream, and the tags sit on a later one. Its title is its file name, `08 flac`, and the
  check finds it by that name.
- `formats-probe` writes with the host's ffmpeg, which needs libmp3lame, libvorbis, libopus, and the
  WMA encoder. The dev shell's has them.
- The music web app's gapless player asks for `fmp4-flac` or `fmp4-aac` for every song in
  Chromium, so the check reaches the `aac-320` that HTML audio asks for only after a gapless stream
  failed. Music's unit tests (`apps/media/src/music/audio-formats.test.ts`) transcode every format
  to its gapless profile, and to `aac-320` when browsers can't play the file.
- The `Formats` library is Lucía's alone until it is shared. Its songs show in her search, Songs
  page, and counts: remove the library from its page in the account client before a recipe that
  counts songs.
- A song plays from the server's cache of transcodes after its first play. A fragmented stream
  fails, if it does, while the server still encodes it, so run the check on a library scanned
  for it: a second run over the same songs can pass where the first failed.
- Search can rank another format first, as `Opus in Ogg (.opus)` for `Opus in Ogg (.ogg)`. Its
  row's `Play` button shows to the pointer only on hover, so the check presses Enter on it.
- A run takes about a minute and a half.
