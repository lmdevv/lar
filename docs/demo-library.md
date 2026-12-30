# Demo library

`ghcr.io/lmdevv/media-demo-library:v2` holds demo films, shows, and music as a data-only image,
so a server can show every feature without your own media and without a download script. It
holds about 8.3 GB: the full set of `scripts/demo-library.sh` (about 6.9 GB), its `hdr` set from
`ghcr.io/lmdevv/hdr-demo-library:v1` (about 0.75 GB), and five albums from
`ghcr.io/lmdevv/music-demo-library:v1` (about 520 MB).

| Folder                                          | What it exercises                                                                                                                            |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `Movies/Big Buck Bunny (2008)`                  | Direct play (H.264 and AAC in MP4)                                                                                                           |
| `Movies/Elephants Dream (2006)`                 | A QuickTime `.mov`                                                                                                                           |
| `Movies/Sintel (2010)`                          | MKV with AC3 5.1 and ten embedded subtitles, played as HLS with the audio transcoded                                                         |
| `Movies/Tears of Steel (2012)`                  | Sidecar subtitles in 20 languages                                                                                                            |
| `Movies/Cosmos Laundromat - First Cycle (2015)` | A sort title and sidecar subtitles                                                                                                           |
| `Movies/[movies] Feature Test (2010)`           | Four versions of one title: direct play with chapters, HDR10 HEVC, multiple audio tracks with text and image subtitles, interlaced SD MPEG-2 |
| `Movies/Sol Levante (2020)`                     | Real HDR10 from a studio master, in two versions: 4K HEVC Main 10 with E-AC-3 5.1 and AAC stereo in MKV, 1080p AV1 10-bit in MP4             |
| `Shows/Caminandes (2013)`                       | Three episodes of VP8 and Vorbis in Ogg, always transcoded                                                                                   |
| `Shows/Pioneer One (2010)`                      | A six-episode season, for Continue Watching and the next episode                                                                             |
| `Music/raymundo mendoza/translations ep`        | Five lossless FLAC tracks                                                                                                                    |
| `Music/Dadive/Frightening Freighters EP`        | Two lossless FLAC tracks that ship untagged; the download script tagged them                                                                 |
| `Music/Doc & Lena Selyanina/Cosmic Lullabies`   | Three long MP3 tracks, and one artist across two albums                                                                                      |
| `Music/Doc & Lena Selyanina/Vienna Blue`        | Seven MP3 tracks with per-track credits                                                                                                      |
| `Music/Andy G. Cohen/Prisma`                    | An eleven-track MP3 album                                                                                                                    |

Every title has a Kodi-style NFO, so it matches with `TMDB=off`, and local artwork. Every album
has its cover as `cover.jpg`. The image also holds `CREDITS.md` for the films,
`Movies/Sol Levante (2020)/CREDITS.md` for Sol Levante, and `Music/CREDITS.md` for the music; the
credits are below.

## Use it with Docker Compose

`deploy/compose/compose.demo.yaml` mounts the image read-only at `/media/library` in place of
`LAR_LIBRARY` (Docker 28 or later). Docker pulls it once per machine, and every container that
mounts it shares that copy. From `deploy/compose`:

```sh
docker compose -f compose.yaml -f compose.demo.yaml up -d
```

Open the web app, create the owner account, and add `/media/library/Movies` as a movies library
and `/media/library/Shows` as a shows library. With plain `docker run`, the same mount is
`--mount type=image,source=ghcr.io/lmdevv/media-demo-library:v2,target=/media/library`. To mount
only the music, add `image-subpath=Music` to that mount.

## Build a library with the script

`scripts/demo-library.sh` downloads the films and shows into a folder of your own, with no image:

```sh
scripts/demo-library.sh --dir ~/movies-demo                 # about 3 GB
scripts/demo-library.sh --dir ~/movies-demo --set minimal   # about 0.6 GB
scripts/demo-library.sh --dir ~/movies-demo --set full      # about 6 GB, adds Pioneer One
scripts/demo-library.sh --dir ~/hdr-demo --set hdr          # about 0.75 GB, Sol Levante alone
```

It needs `curl`, `ffmpeg`, and `unzip`, plus `spumux` from dvdauthor for the image subtitle. The hdr
set needs an ffmpeg with zimg, libx265, and SVT-AV1. `nix develop` has all of them.

Point `LAR_LIBRARY` at `~/movies-demo`, then add its `Movies` folder as a movies library and its
`Shows` folder as a shows library. The hdr set makes only `~/hdr-demo/Movies`. Credits and licenses
are written to `CREDITS.md` in the library folder.

## Build the image

`deploy/demo-library/Dockerfile` builds the image from three published images, each pinned by
digest. `ghcr.io/lmdevv/movies-demo-library:v1` is the base, so its film and show layers carry
over byte for byte. Sol Levante comes from `ghcr.io/lmdevv/hdr-demo-library:v1`, one layer per
version, and the albums from `ghcr.io/lmdevv/music-demo-library:v1`, one layer each, under
`Music`. The build downloads nothing from the films' and albums' own sources.

`scripts/build-demo-library.sh` builds the image into the local Docker and checks that it holds
every folder above, with the Feature Test's four versions, Sol Levante's two, every episode, and
all 28 tracks. The Demo library workflow runs it on pull requests, where it publishes nothing.
Started by hand or by a push to main, it also publishes the version named in
`deploy/demo-library/image` for amd64 and arm64. It skips a version that is already published and
refuses one with a source that lacks its digest.

A published version never changes. Main must name a version only once it is published and pinned,
because `verify-media up` and `compose.demo.yaml` pull it as soon as main names it. To change what
goes in:

1. On the pull request, set the new version's tag, with no digest, in `deploy/demo-library/image`
   and `deploy/compose/compose.demo.yaml`. `scripts/check-deploy.sh` checks that they match.
2. Once the change is reviewed, publish it from the pull request's branch:
   `gh workflow run demo-library.yml --ref <branch>`.
3. Pin both files to `<tag>@sha256:<digest>` on the same branch. The digest is the first `Digest`
   that `docker buildx imagetools inspect <tag>` prints, the one for both platforms.
4. Merge. The push to main finds the version published and builds nothing.

Docker resolves a pinned reference by its digest alone, so a new tag beside the old digest still
mounts the old version.

### The HDR source

`ghcr.io/lmdevv/hdr-demo-library:v1` holds `scripts/demo-library.sh --set hdr`: Sol Levante
encoded from Netflix's 37 GB HDR10 master (ProRes 4444 XQ, 3840x2160, 12-bit BT.2020 PQ, graded on
a P3 D65 display from 0.0001 to 1000 cd/m²), with its NFO, a poster and background tone mapped to
SDR, and its `CREDITS.md`. Both versions carry the master's colours and mastering display, and no
content light level, which Netflix did not publish. Each version's constant rate factor, which
sets its quality and size, is set once, in the script's `sol_levante`.

| Version                                            | Video                           | Audio                                                                               |
| -------------------------------------------------- | ------------------------------- | ----------------------------------------------------------------------------------- |
| `Sol Levante (2020) {edition-4K HDR10}.mkv`        | HEVC Main 10, 3840x2160 (x265)  | E-AC-3 5.1 at 640 kb/s (`Surround 5.1`, default), AAC stereo at 192 kb/s (`Stereo`) |
| `Sol Levante (2020) {edition-1080p HDR10 AV1}.mp4` | AV1 10-bit, 1920x1080 (SVT-AV1) | AAC stereo at 192 kb/s                                                              |

`scripts/build-hdr-demo-library.sh` builds it, from a finished folder (`--from DIR`) or by
running the set itself, and first checks that the folder holds exactly the files the Dockerfile
names and that both versions read back as HDR10: their codecs, sizes, PQ and BT.2020 tags, audio
tracks, and the first picture's mastering display. `--excerpt SECONDS` encodes only the master's
start, read over HTTP, and `--push` refuses a version that lacks any of the film's pictures.

The HDR demo library workflow builds from a 3-second excerpt and publishes nothing: a GitHub
runner reads Netflix's bucket at about 1 MB/s, so the master alone would outlast a job. Publish the
version named in `deploy/hdr-demo-library/image` from a machine that holds the finished set, signed
in to `ghcr.io` with a token that may write packages:

```sh
scripts/build-hdr-demo-library.sh --from DIR --push
```

A published version is never overwritten. GitHub makes a new package private; set it to public
once in the package's settings, so a pull with no sign-in can read it.

A new version follows the same order as the demo library's. On the pull request, set its tag with
no digest in `deploy/hdr-demo-library/image` and in the `FROM ... AS hdr` line of
`deploy/demo-library/Dockerfile`. `scripts/check-deploy.sh` checks that they match. Publish it with
the command above, then pin both. The demo library needs a new version in the same pull request,
and the workflow publishes it only after the HDR source is pinned.

## Credits

Every film and album here is free to share under the license listed. The NFO summaries are the
project's own words. The artists, studios, and labels do not endorse Lar.

| Item                                          | Made by                                      | License      | Source                                                        |
| --------------------------------------------- | -------------------------------------------- | ------------ | ------------------------------------------------------------- |
| Big Buck Bunny (2008)                         | Blender Foundation, peach.blender.org        | CC BY 3.0    | archive.org/details/BigBuckBunny_124                          |
| Elephants Dream (2006)                        | Blender Foundation, orange.blender.org       | CC BY 2.5    | download.blender.org/ED                                       |
| Sintel (2010)                                 | Blender Foundation, durian.blender.org       | CC BY 3.0    | download.blender.org/durian                                   |
| Tears of Steel (2012)                         | Blender Foundation, mango.blender.org        | CC BY 3.0    | download.blender.org/demo/movies/ToS                          |
| Cosmos Laundromat: First Cycle (2015)         | Blender Institute, gooseberry.blender.org    | CC BY 4.0    | archive.org/details/CosmosLaundromatFirstCycle                |
| Caminandes (2013-2016)                        | Blender Institute, caminandes.com            | CC BY 3.0    | archive.org (caminandes-1/2/3)                                |
| Pioneer One (2010)                            | Josh Bernhard and Bracey Smith               | CC BY-SA 4.0 | archive.org (pioneer-one-ep.-1 … 6)                           |
| Sol Levante (2020)                            | Netflix and Production I.G                   | CC BY 4.0    | opencontent.netflix.com                                       |
| raymundo mendoza, translations ep (2010)      | raymundo mendoza, released by unfoundsound   | CC BY 3.0    | archive.org/details/unfound53                                 |
| Dadive, Frightening Freighters EP (2018)      | Dadive, released by monoKraK                 | CC BY-SA 3.0 | archive.org/details/MonoKraK207Dadive_FrighteningFreightersEP |
| Doc & Lena Selyanina, Cosmic Lullabies (2008) | Doc & Lena Selyanina, released by Musictrade | CC BY 3.0    | archive.org/details/mt018                                     |
| Doc & Lena Selyanina, Vienna Blue (2009)      | Doc & Lena Selyanina, released by Musictrade | CC BY 3.0    | archive.org/details/mt021                                     |
| Andy G. Cohen, Prisma (2021)                  | Andy G. Cohen                                | CC BY 4.0    | archive.org/details/andy-g.-cohen-prisma                      |

The "[movies] Feature Test" versions are cut and re-encoded from Sintel (CC BY 3.0, Blender
Foundation). Both versions of Sol Levante are re-encoded from Netflix's HDR10 master,
[`SolLevante_HDR10_r2020_ST2084_UHD_24fps_1000nit.mov`](https://s3.amazonaws.com/download.opencontent.netflix.com/SolLevante/hdr10/SolLevante_HDR10_r2020_ST2084_UHD_24fps_1000nit.mov). Posters, backgrounds, and stills are frames
taken from each film, Sol Levante's tone mapped to SDR. The albums' audio
and supplied covers are reproduced as their sources distribute them. The Dadive FLAC files are the
Internet Archive's lossless encodings of the original WAV recordings, and the download script
added the artist, album, title, and track tags they lack; the audio is unchanged. Vienna Blue also
credits Mahmoud el Kipikapi (guitar on "Wanderer"), KraftiM, Softspace, and TheOmen (voices on
"Doppelgänger"), the Internet Archive (the Sigmund Freud recording), and Corsica_S, Ingsey101, and
Acclivity (sound samples), per its
[release notes](https://archive.org/download/mt021/mt021_release_info.txt). Adaptations of the
CC BY-SA material must keep its license.
