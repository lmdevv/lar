# 0032. Time subtitles and lyrics to the file on the server

- Status: Accepted, 2027-01-01
- Decision: The owner's subtitle and lyrics synchronization requirements of 2027-01-01

## Context

OpenSubtitles lists subtitles for a title, not for a file. One made for a 25 fps broadcast drifts
against a 23.976 fps disc, and one made for another cut is right until the first scene that
differs. The players' delay is one constant on one device. It cannot follow a drift or a cut, and
it does not reach a burned-in subtitle, AirPlay, or a Chromecast.

LRCLIB matches a song by its tags and a length within two seconds. Another release of the song can
have the same words with a longer intro.

A wrong correction is worse than none: it breaks a subtitle that was right, or hides that the file
is the wrong one.

## Decision

### The server finds a timing, and the core keeps it

The media service reads the files, so it does the matching. Convex decides who may ask, queues the
work, and keeps the answer. The source is never rewritten. A timing is a map kept beside it: up to
twelve pieces, each from a time in the source, with a rate and an offset
(`packages/contracts/src/timing.ts`). Dropping the map gives the source's own times back.

- **A subtitle's timing** sits on the media file, by track ID, within the document's budget
  (ADR 0013). It holds what was found (`moved`, `fits`, or `unproven`), from which evidence, and
  the editor's choice between the synced and the original times. It names the size and change time
  of the video and of the subtitle it was found for, and applies only while both are the same.
- **A song's shift** is one offset on its LRCLIB answer. An editor's own shift
  (`music.lyrics.shift`) wins over the one from the audio. Lyrics from the song's folder or tags
  are the owner's and are never moved.

### Better matches first

A search sends OpenSubtitles the file's hash, its size with the first and last 64 KiB summed, next
to the title. Subtitles listed for that hash are made for this very file, come first, and are marked
so. They are still checked.

### The check is a job

`movies.subtitles` runs in a pool of its own, one at a time (ADR 0014). Downloading a subtitle
queues it, and so does a scan that finds the video changed. `subtitles.sync` asks for it again, or
for a subtitle beside the video. The job tries two kinds of evidence:

1. **Another track of the file.** A text or bitmap (Blu-ray PGS, DVD VobSub) subtitle track inside
   the video is timed for it. Where it shows a line, someone is speaking, in whatever language
   either one is. Up to two non-forced tracks are tried, text before bitmap. Short tracks of 12 to
   59 lines use strict one-to-one start-time matching (at least 75% of the longer track within
   150 ms at one clear offset) so short clips stay safe from wrong-film matches.
2. **The audio.** ffmpeg decodes the primary audio track (skipping commentary and narration tracks
   when another stream exists) once, at the lowest priority. Dialogue sits in the middle of the mix
   between about 400 and 2,300 Hz, so 50 times a second the server measures that band in the middle
   less the sides, against the ten seconds around it (`sync/vocal-activity.ts`).

The fit (`sync/timing-fit.ts`) uses only lines of dialogue. Sound descriptions, songs, and speaker
names are no evidence, but they move with the lines around them. A line's evidence at an offset is
the voice under its words less the voice in the pause before it. The search tries every offset
within five minutes at seven frame-rate ratios (requiring a non-unity rate to beat rate 1.0 by at
least 0.5 deviations so in-sync or constant-offset short films are not pulled onto a slight drift),
in blocks of 30 lines, with a price for each change of offset. It then tries slow drifts, and last
looks for cuts between blocks of six lines.

### Proof before any change

Every offset the search tries also measures what chance reaches. A fit must stand at least 8
deviations above that, each piece around a cut 5, and no more than an eighth of the film may have
no voice where the fit puts its lines. A cut found in short blocks must reach 6.5. Where the most
sensitive search disagrees with the answer on more than an eighth of the film, the answer does not
count. Anything else is `unproven`, and the subtitle stays as it came. So does one that is within
250 ms everywhere.

A song has less to go on, since instruments play where voices do. Its whole, its thirds, its even
lines, and its odd lines must each find the same place within 8 seconds, with no second place
nearly as good. A shift under 400 ms is not applied.

### Every output gets the same times

The converter applies the map, so WebVTT for the players and the Chromecast and the HLS subtitles
for AirPlay carry it, and the burned-in script is moved the same way before libass draws it. The
WebVTT address answers `private, no-store`, and a player that sees a new timing loads the subtitle
again. A picture with a subtitle burned in keeps its timing until the stream restarts. The viewer's
own delay still adds to it.

## How well it works

Measured on 2027-01-01. The constants were chosen on the same recordings, so expect a little less on
others.

- **Right film:** 27 of 32 human-made subtitles for 19 public-domain films were proven from the
  audio. Both for _Plan 9 from Outer Space_ were not, nor were three where part of the film fits in
  more than one place.
- **Edited:** those 27 were shifted, sped up, and cut in eight ways. 214 of the 216 were proven.
  On average every line of a shifted or sped-up one was within 200 ms, and 98 to 99.7 percent of
  one that was cut. The worst had 86 percent.
- **Wrong film:** in 1,887 pairs of a subtitle with another recording, the only ones accepted were
  other prints of the same film.
- **Short pieces with a break:** 22-minute parts of those films were broken at a random place by
  3.5 to 62 seconds. Of 720, 71 percent came out right, 18 percent were unproven, 9 percent kept 4
  to 12 percent of their lines wrong, and 2 percent more than that. The wrong lines are a stretch of
  up to some 30 next to the break or an end.
- **Songs:** of 79 songs with known line times, 74,000 wrong pairings gave no false shift, and only
  about one song in ten could be proven.
- **Cost:** a film's audio reads in 7 to 17 seconds with eight at once. The search takes a few
  seconds, holds the event loop for at most about 20 ms at a time, and peaks under 100 MB.

## Consequences

An episode's recap or a last scene of a few lines can stay off when the rest is right. The editor
can switch the subtitle back to its original times. Films with little dialogue, loud scores, or
machine-made subtitles often stay unproven. Bitmap tracks (PGS, VobSub) are used as timing
references via bounded packet inspection without OCR or video decoding.

Most lyrics stay where LRCLIB has them, and `music.lyrics.shift` is there for the rest. Timed
lyrics found before this check are looked up again when they are next asked for and older than 30
days.

## Alternatives

- **Speech recognition, on the server or as a service.** It would also give words to compare. It
  needs a model per language, gigabytes or a GPU, or the audio leaving the house.
- **A neural voice detector.** It tells speech from music better, which songs need most, but adds a
  model and a native runtime to every image. The measure here needed neither to keep films apart.
- **Rewriting the subtitle file.** Simple to serve, but it loses the original, and sidecars sit on
  read-only mounts.
- **Correcting in the players.** Each would need the map and its own code, and burned-in subtitles,
  AirPlay, and Chromecast would still be wrong.
- **One constant offset.** It cannot follow a drift or a cut.
