# Browse

A user looks through their music: Home's rows, the Albums, Artists, and Songs pages, an artist's
page, and Liked songs, which the like button on any song fills. Likes are the person's own, and the
CLI reads the same list.

## Sub-features

- `browse-home` greets the person under the library's song count and shows `Recently added` and
  `Recently played artists`.
- `browse-home-ios` shows the iOS app's Home: the person's shelves in the shared order, then
  `Recently played`. A mix tile plays the mix; a song row plays its shelf from that song.
- `browse-albums` lists the albums, and `browse-songs` every song with a count and total time.
- `browse-artist` lists the artists and opens one with `Latest in library` and `Top songs`.
- `like-song` likes and unlikes a song from its row.
- `liked-page` lists the liked songs, newest first, at `/liked`.
- `liked-cli` reads the likes with `lar music likes list`.

## How to get to it (user POV)

- Desktop web: the Library sidebar's `Home`, `Albums`, `Artists`, `Songs`, and `Liked songs`, or
  the keys `g h`, `g a`, `g r`, `g s`, and `g l`. Each item's tooltip shows its keys.
- A song row's `Like <title>` button, which then reads `Unlike <title>`.
- Terminal: `lar music likes list`, `lar music albums list`, and
  `lar music albums tracks --album-id <id>`.

## Driving it with verify-media

Preconditions:

- `$S doctor` passes, and the side holds the demo library and the seed, so Lucía likes `Wanderer`,
  `Doppelgänger`, and `Hoist`.

- **Home.** Run `$S browser --app music open /` and
  `$S browser --app music wait --role heading --name "Recently added"`. The page's first heading
  is a greeting with the person's name, such as `Good morning, lucia`, under the song count alone,
  `28 songs`.
- **iOS Home.** The seed alone gives Lucía `Recently added` and `Recently played`; the other
  shelves need plays spread over months, which `$S cli -- music play report-offline --json
  '{"plays":[{"trackId":"<id>","playedAt":<ms>}],"clockOffsetMs":0}'` records back-dated (500 a
  call). Track ids come from `$S cli -- music albums tracks --album-id <id>`. What each shelf
  needs, from `packages/platform/convex/music/personal.ts`:
  - `Back in rotation`: any plays. `On repeat`: a song played often and about once this month.
  - `Top artists`: plays. `Made for you`: an artist, genre, or decade with 15 songs or more for
    the mix; in the demo library that is Doc & Lena Selyanina and raymundo mendoza, not Andy G.
    Cohen's one 11-song album.
  - `Forgotten favorites`: 5 plays or more, none in the last 60 days.
  - `Never played`: an album added over 14 days ago that the person never played. A fresh stack's
    albums are all new, so back-date one: make an admin key in the side's container with
    `docker exec -u 0 <container> sh -c 'LD_PRELOAD=/app/convex/argv-secret.so ARGV_SECRET_FILE=/data/core/secrets/instance_secret /app/convex/generate_key core @ARGV_SECRET_FILE | tail -n 1'`,
    POST `{"path":"_system/frontend/patchDocumentsFields","args":{"table":"albums","ids":["<albumId>"],"fields":{"addedAt":<ms>}},"format":"json"}`
    to `<side>/convex/api/mutation` with `Authorization: Convex <key>`, delete the key, and say
    so in the evidence.

  One plan that fills every shelf: Prisma's first five songs 6 plays each 70–140 days ago, five
  more songs 4 plays each in the last 6 days, three more 2 plays each 1–10 days ago, and Cosmic
  Lullabies back-dated 30 days and never played. `$S cli -- music library personal` prints the
  shelves. On the simulator, Home's headings read `Back in rotation`, `On repeat`, `Top artists`,
  `Made for you`, `Recently added`, `Forgotten favorites`, `Never played`, `Recently played`; a
  new person such as Sam sees `Recently added` and `Never played` alone. Tap a mix tile
  (`raymundo mendoza mix`): `$S cli -- music queue list` then holds
  `$S cli -- music library mix --kind artist --key <artistId> --day <YYYY-MM-DD>`'s songs in
  order, shuffle off. With `ios offline on`, the same tap answers at once with an alert,
  `Can’t reach the server. Downloaded songs play without it.`
- **Songs.** Run `$S browser --app music click --role link --name Songs --exact --in navigation=Library`.
  The heading `Songs` stands under `28 songs · 3 h 17 min of music`, with the table `Songs`.
- **Artist.** Run `$S browser --app music click --role link --name Artists --in navigation=Library`:
  the heading `Artists` and four links, `Andy G. Cohen`, `Dadive`, `Doc & Lena Selyanina`, and
  `raymundo mendoza`. Then `$S browser --app music click --role link --name "Andy G. Cohen" --in main --nth 0`
  opens the artist with the headings `Latest in library` and `Top songs`.
- **Liked songs.** Run `$S browser --app music click --role link --name "Liked songs" --in navigation=Library`.
  The heading `Liked songs` stands under `3 songs · 21 min`, with the table `Liked songs`, and
  `$S cli -- music likes list` lists `Hoist`, `Doppelgänger`, and `Wanderer`.
- **Like.** Open `Prisma` from `/albums` as in [Playback](./playback.md), hover a row with
  `$S browser --app music hover --role row --name Decapod --in main`, and run
  `$S browser --app music click --role button --name "Like Decapod" --in main`.
  `$S cli -- music likes list` then lists `Decapod` first. Take it off again with
  `$S browser --app music click --role button --name "Unlike Decapod" --in main`.
- **Proof.** `$S browser --app music screenshot --path captures/verify/<run>/after/music/browse/liked.png`
  on Liked songs, and save `$S cli -- music likes list` beside it.

## Gotchas

- `Songs` needs `--exact` in the sidebar: `Liked songs` and each playlist's `<n> songs` hold the
  same word.
- Likes are per person: Mateo likes `Drifting Cargo`, and Aiko `Neptune` and `Naughty Waltz`.
- A mix tile's loading state lasts about 200 ms on a local stack: catch it in a recording, not a
  screenshot.
- An offline relaunch shows the saved Home, personal shelves included, for about 8 seconds, then
  `Your server is out of reach.` unless the phone holds downloads. Screenshot it the moment Home
  appears; the dev client spends a minute or two downloading the bundle first.
