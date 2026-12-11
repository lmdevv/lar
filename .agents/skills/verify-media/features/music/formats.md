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

- **Check.** `$S formats-check` plays each song through the CLI's search and the music web app
  (`scripts/formats-check.mjs`), prints a row per format, and exits 1 when any row fails. Its rows
  and a Now Playing screenshot per format land in `captures/verify/<run>/<side>/music/formats/`.
- **One by hand.** With `Open Now Playing` on a song, the `Now Playing` dialog shows two times
  beside the seek bar, such as `0:03` and `−0:26`.

## Gotchas

- `formats-probe` writes with the host's ffmpeg, which needs libmp3lame, libvorbis, libopus, and the
  WMA encoder. The dev shell's has them.
- The `Formats` library is Lucía's alone until it is shared. Its songs show in her search, Songs
  page, and counts: remove the library from its page in the account client before a recipe that
  counts songs.
- A song plays from the server's cache of transcodes after its first play. A fragmented stream
  fails, if it does, while the server still encodes it, so run the check on a library scanned
  for it: a second run over the same songs can pass where the first failed.
- A run takes about a minute and a half.
