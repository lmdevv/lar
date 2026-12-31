# Demo data

Every side starts from the same data, so evidence from any machine looks alike and shows nothing
personal or unlicensed.

- **Library.** `ghcr.io/lmdevv/media-demo-library:v2`, pinned by digest in
  `deploy/demo-library/image`, holds seven movies (Big Buck Bunny, Elephants Dream, Sintel, Tears
  of Steel, Cosmos Laundromat, the four-version `[movies] Feature Test`, and Sol Levante in real
  HDR10, as 4K HEVC and 1080p AV1), two shows (Caminandes, 3 episodes, and Pioneer One, 6), and
  five Creative Commons albums under `Music` (28 songs, two of them FLAC EPs), about 8.3 GB with
  their `CREDITS.md` files. It's a data-only image that every side mounts read-only, so Docker
  keeps one copy per machine. A published version never changes; `scripts/build-demo-library.sh`
  builds it from the published movies, HDR, and music demo images, and the Demo library workflow
  publishes the version in `deploy/demo-library/image`. When the pull fails, check Docker and
  access to `ghcr.io`, then retry. [docs/demo-library.md](../../../../docs/demo-library.md) has the
  details.
- **People.** One set of people for both products, with the password `password123`. Each is a
  core user named by their username, and a kid is their own user:

  | Who   | Core user | Role                  | CLI                    |
  | ----- | --------- | --------------------- | ---------------------- |
  | Lucía | `lucia`   | owner                 | `$S cli --`            |
  | Mateo | `mateo`   | admin                 | `$S cli --as mateo --` |
  | Aiko  | `aiko`    | member                | `$S cli --as aiko --`  |
  | Sam   | `sam`     | member                | `$S cli --as sam --`   |
  | Kid   | `kids`    | member, limited to PG | `$S cli --as kids --`  |

  Mateo, Aiko, and Sam joined from invite links that Lucía made in the account client's Admin,
  Users (`/admin`), and Lucía made the kid's account there with a password.
- **Ratings.** The films ship unrated, and a limited person hides unrated titles, so
  Lucía rated them: Big Buck Bunny `G`, Caminandes `TV-Y`, Cosmos Laundromat `PG`, Elephants Dream, Sintel,
  Sol Levante, and Tears of Steel `PG-13`, and Pioneer One `TV-14`. The Feature Test stays `NR`.
- **Access.**
  - A core library is private to whoever made it until it is shared, admins
    included. Lucía made both. `Movies` is shared with Mateo (manages), Aiko, and `kids` (view);
    `Shows` with Mateo (manages) and everyone on the server (view). `kids` is limited to a
    minimum viewer age of 7 (PG) with unrated titles hidden, and is listed on shared devices, so
    a shared browser's picker at `/` shows its tile.
  - Lucía, Mateo, and Aiko see all 9 titles. Sam sees only Caminandes and Pioneer One: a movie's
    page reads `This title isn't here`, and the CLI's `titles get` fails.
  - The kid (`kids`) sees Big Buck Bunny, Caminandes, and Cosmos Laundromat.
- **Watching.** Aiko stopped Elephants Dream halfway and watched Pioneer One episodes 1 and 2, so
  her `Continue watching for aiko` row shows `Pioneer One · S1:E3` (next: Alone in the Night) and
  `Elephants Dream` (50% watched). Her My List holds Sintel, Tears of Steel, and Caminandes;
  Mateo's holds Cosmos Laundromat.
- **Keys.** `up` hands Compose only the settings it writes, so a side has no OMDb key and reaches
  TMDB with the built-in key, through the internet. Scans add TMDB's details to the demo titles'
  own: Elephants Dream gains a `TMDB 5.8` score, a `Trailer` button, its writers, and cast photos.
  A TMDB search in Fix match finds real titles, and a metadata refresh succeeds.
- **Music.** Setup adds a `Music` library over `/media/library/Music` from the account client's
  Admin, Libraries, and `music-core-seed.mjs` shares it with Mateo (manages) and everyone on the
  server (view), so everyone plays it, then makes these playlists, sharing, and likes through each
  person's Lar CLI. The kid's restrictions hide explicit songs.
  - Lucía's `Sunday morning` (4 songs) is shared with Mateo as a collaborator, and with Aiko and
    Sam as viewers.
  - Lucía's `Deep focus` (4 songs) and Aiko's `Waltzes` (2 songs) are private.
  - Mateo's `Lossless` (the 7 FLAC songs) is shared by link.
  - Lucía likes `Wanderer`, `Doppelgänger`, and `Hoist`. Mateo likes `Drifting Cargo`. Aiko likes
    `Neptune` and `Naughty Waltz`.

Sign a movies page in as anyone with `$S browser sign-in --page aiko --username aiko` (at `/`,
then `/movies`), and a music page with `$S browser sign-in --app
music --page aiko-music --username aiko`. `--library fixtures` generates the stack tests' short
fixture titles instead (`Big Buck Fixture`, `Fixture Show`), with no music. It needs no download,
but the seeds need the demo titles and songs, so pair it with `--no-seed`.
