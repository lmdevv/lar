# Lar Music verification map

This directory is the maintained source for verifying what a Lar Music user sees and does on a
verify-media side: the music client at `/music`, the `lar` CLI's `music` group, and the music
iOS app. Read this index before you drive the app, then use the matching feature file as the
recipe. Every browser command takes `--app music` on the page's first command, and the CLI's
music commands start with `music`; Connect's are `auth targets`.

## Baseline preconditions

- A side is up through `$S up [--side S]`, and `$S doctor [--side S]` passes, with the line
  `ok    /music is the music client`.
- The side holds the demo library's `Music` library: 5 albums by 4 artists, including
  `Vienna Blue` by `Doc & Lena Selyanina`, whose songs include `Wanderer` and `Doppelgänger`.
  Read them from `$S cli -- music albums list`.
- The side holds the seeded people of the [movies map](../README.md), the playlists
  `Sunday morning`, `Deep focus`, `Lossless`, and `Waltzes`, and their likes.

## Driving conventions

- Start every recipe from the baseline state unless its preconditions say otherwise. A recipe
  that changes data (a playlist, a like) leaves it there. Remove it through the app or the CLI
  when the next recipe needs the baseline.
- A shortcut key such as `n` or `/` types into a focused field instead. On `/search` the field
  has focus, so open a page where focus is outside fields, such as an album, before you press it.

## Features

- [Music library](./library.md) covers adding the `Music` library from the account client's
  Admin, Libraries, its scan, and opening `/music` with the same sign-in.
- [Browse](./browse.md) covers Home, the Albums, Artists, and Songs pages, an artist's page, and
  Liked songs with the like button.
- [Playback](./playback.md) covers playing, pausing, and skipping with real audio on desktop and
  phone web, the queue and history from the CLI, and the music iOS app.
- [Lyrics](./lyrics.md) covers timed and plain lyrics in Now Playing, seeking from a line, the
  CLI's read, and the admin's online lookups.
- [Audio formats](./formats.md) covers a song in every format the scanner accepts: its codec and
  length from the CLI, real audio in the web app, and Now Playing's times.
- [Search](./search.md) covers the search page, the `/` shortcut, accent folding, and CLI search.
- [Playlists](./playlists.md) covers creating, adding to, renaming, and deleting playlists from
  the web and from the CLI.
- [Casting](../casting.md) covers casting a song to a scripted Chromecast from Play on, the cast on
  another device's list, and AirPlay in the iOS app's Now Playing.
- [Connect](./connect.md) covers "Play on": moving playback between a person's devices, pausing,
  seeking, and loading an album on another one, and the remote control's band.
- [Jams](./jams.md) covers starting a Jam, joining it by its link on the web and in the iOS app,
  approval, locked Jams, adding, reordering, gapless song changes in step, and hidden songs.
