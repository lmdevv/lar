# Browse

A user looks through their music: Home's shelves, the Albums, Artists, and Songs pages, an artist's
page, and Liked songs, which the like button on any song fills. Likes are the person's own, and the
CLI reads the same list. Home's shelves come from what the person plays, so each person sees their
own.

## Sub-features

- `browse-home` greets the person under the library's song count, then shows quick tiles (the
  albums back in rotation, the person's playlists, then the albums added last; 1 column on phone
  web) and these shelves, in this order, each only when it has something: `On repeat`,
  `Top artists`, `Made for you`, `Recently added`, `Forgotten favorites`, and `Never played`. A
  person who has played nothing sees the tiles, `Recently added`, and `Never played`.
- `home-song-shelf` plays a song shelf from a row: the whole shelf, from that song.
- `home-mix` plays a mix from `Made for you`: today's songs, in the mix's order, shuffle off.
- `browse-home-ios` shows the iOS app's Home: `Back in rotation` as large cards first, then the
  person's shelves in the shared order and `Recently played`. A mix tile plays the mix; a song row
  plays its shelf from that song.
- `browse-albums` lists the albums, and `browse-songs` every song with a count, total time,
  `Filter songs`, and `Shuffle all`.
- `browse-artist` lists the artists and opens one with `Latest in library` and its songs.
- `artist-artwork` heads an artist's page with a wide banner, else a portrait, else an album's
  cover on desktop and iPad (on phone web and iPhone, a portrait takes precedence over a banner),
  and lets an admin upload, clear, or refresh the two images.
- `artist-artwork-lookup` finds missing artist images online, which an admin can turn off.
- `like-song` likes and unlikes a song from its row.
- `browse-actions` opens actions for the selected song, album, artist, or playlist in place.
- `liked-page` lists the liked songs, newest first, at `/liked`.
- `liked-cli` reads the likes with `lar music likes list`.

## How to get to it (user POV)

- Desktop web: the Library sidebar's `Home`, `Albums`, `Artists`, `Songs`, and `Liked songs`, or
  the keys `g h`, `g b`, `g a`, `g s`, and `g l`. Each item's tooltip shows its keys.
- A song row's `Like <title>` button, which then reads `Unlike <title>`.
- On desktop, right-click a song row, album, artist, or playlist. On iOS, touch and hold it.
- An admin's `More actions for <artist>`, then `Manage artwork…`, and in the account client Admin,
  Libraries, `Artist artwork`.
- Terminal: `lar music likes list`, `lar music albums list`, and
  `lar music albums tracks --album-id <id>`.

## Driving it with verify-media

Preconditions:

- `$S doctor` passes, and the side holds the demo library and the seed, so Lucía likes `Wanderer`,
  `Doppelgänger`, and `Hoist`.

- **Home.** Run `$S browser --app music open /` and
  `$S browser --app music wait --role heading --name "Recently added"`. The page's first heading
  is a greeting with the person's name, such as `Good morning, lucia`, under the song count alone,
  `28 songs`. Each shelf is a region named by its title, so `--in region="On repeat"` scopes to it.
- **Listening history.** The seed plays nothing, so the personal shelves start empty. Give a person
  counted plays as a device back online sends them, with the times you choose:
  `$S cli --as aiko -- music play report-offline --json '{"plays":[{"trackId":"<id>","playedAt":<epoch ms>}],"clockOffsetMs":0}'`,
  up to 500 at once, with track ids from `$S cli -- music albums tracks --album-id <id>`. Three
  plays of a song in the last month put it in `On repeat`; five plays over 60 days ago put it in
  `Forgotten favorites`; any play adds its artist to `Top artists` and its album to the tiles;
  mixes need 15 songs of a played artist, genre, or decade. `$S cli --as aiko -- music library personal`
  prints the shelves as Home reads them.
- **Never played** lists albums added 14 days ago or more that the person never played. A fresh side
  has none, and no user action makes one, so report the shelf as not reached there. The shelf's
  own tests are in `packages/platform/test/music/home-shelves.test.ts`.
- **Song shelf.** On desktop, hover a row in `--in region="On repeat"` (`hover --role row --in
  region="On repeat" --nth 0`) and click its play button (`click --role button --name "Play " --in
  region="On repeat" --nth 0`); the player then plays that song, and
  `$S cli --as aiko -- music queue list` holds the whole shelf from it.
- **Mix.** Click `Play <title>` in `--in region="Made for you"`, such as `Play Ambient mix`. The tile
  shows a spinner while its songs load; `music queue get` then reports `shuffle` false, and
  `music queue list` matches `music library mix --kind <kind> --key <key> --day <YYYY-MM-DD>`.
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
  - `Never played`: see above; a fresh side can't show it.

  One plan that fills every shelf but `Never played`: Prisma's first four songs 5 plays each
  70–140 days ago, five more Prisma songs 4 plays each in the last 6 days, plus four songs from
  `Vienna Blue` or `translations ep` 3 plays each in the last 6 days (Prisma has 11 songs total,
  and mixes need at least 15 playable songs in their candidate pool: the artist's own songs plus
  same-genre or same-era songs from other artists). `$S cli -- music library personal` prints the
  shelves. On the simulator, Home's headings read `Back in rotation`, `On repeat`, `Top artists`,
  `Made for you`, `Recently added`, `Forgotten favorites`, `Recently played`; a new person such as Sam
  sees `Recently added` alone. Tap a mix tile
  (`raymundo mendoza mix` or `Doc & Lena Selyanina mix`): `$S cli -- music queue list` then holds
  `$S cli -- music library mix --kind artist --key <artistId> --day <YYYY-MM-DD>`'s songs in
  order, shuffle off. With `ios offline on`, the same tap answers at once with an alert,
  `Can’t reach the server. Downloaded songs play without it.`
- **Songs.** Run `$S browser --app music click --role link --name Songs --exact --in navigation=Library`.
  The heading `Songs` stands under `28 songs · 3 h 17 min of music`, with the table `Songs`.
- **Artist.** Run `$S browser --app music click --role link --name Artists --in navigation=Library`:
  the heading `Artists` and four links, `Andy G. Cohen`, `Dadive`, `Doc & Lena Selyanina`, and
  `raymundo mendoza`. Then `$S browser --app music click --role link --name "Andy G. Cohen" --in main --nth 0`
  opens the artist with the headings `Latest in library` and `Songs`.
- **Artist artwork.** Take the artist's id from `$S cli -- music artists list` and upload a square
  portrait and a wide banner (JPEG, PNG, or WebP, at least 100×100 px):
  `$S cli -- call media.artistArtwork.upload --artist-id <id> --slot portrait --image <portrait.png>`
  and `--slot cover --image <cover.png>`. On desktop, the open page turns into a full-width banner
  with the name over it: `$S browser --app music attr --css "[data-artist-hero-kind]" --attr
  data-artist-hero-kind` prints `banner` when a cover exists (on phone web, `portrait` takes
  precedence over `banner` when both exist), `portrait` with a portrait alone, and `album` before
  either. Then click `--role button --name "More actions for <artist>"` and `--role menuitem --name
  "Manage artwork…"`: the dialog `Manage artwork` lists `Portrait` and `Cover banner` with where
  each came from (`Manual`, `Local folder`, `Automatic`, or `None`), `Upload portrait` / `Replace
  portrait` / `Clear portrait` and `Upload banner` / `Replace banner` / `Clear banner` (`Replace`
  and `Clear` appear only for manual uploads), and `Refresh automatic artwork`. `Clear banner` puts
  the desktop header back to `portrait` (or `album` if no portrait was uploaded). Capture desktop
  and phone: a phone fades the image into the page. Aiko's menu has no `Manage artwork…`, and the
  upload exits 4 as her.
- **Artwork lookups.** Sign an account page in as Lucía (`$S browser --app account sign-in`) and
  open `/admin/libraries`: the region `Artist artwork` has the switch
  `Look up artist artwork online`, optional banner provider keys (`TheAudioDB API key`,
  `Fanart.tv API key`), and the button `Backfill missing artwork`. With the
  switch off the button is disabled, and `$S cli -- music artists artwork-status` prints
  `"remote": false`. Turn it on again when you're done.
- **Liked songs.** Run `$S browser --app music click --role link --name "Liked songs" --in navigation=Library`.
  The heading `Liked songs` stands under `3 songs · 21 min`, with the table `Liked songs`, and
  `$S cli -- music likes list` lists `Hoist`, `Doppelgänger`, and `Wanderer`.
- **Like.** Open `Prisma` from `/albums` as in [Playback](./playback.md), hover a row with
  `$S browser --app music hover --role row --name Decapod --in main`, and run
  `$S browser --app music click --role button --name "Like Decapod" --in main`.
  `$S cli -- music likes list` then lists `Decapod` first. Take it off again with
  `$S browser --app music click --role button --name "Unlike Decapod" --in main`.
- **Context menus.** On Liked songs, run
  `$S browser --app music click --button right --role row --name Wanderer --in main`.
  Choose `File info` and check that the dialog names `Wanderer`. Right-click the album
  `Vienna Blue` on Albums and check that `Play next` becomes available without leaving Albums.
- **iOS previews.** Touch and hold the first album at the edge of the Home shelf and the Albums
  grid. Check the edges as the card lifts. The preview shows the cover and title above the
  actions. The list behind it stays hidden inside the card. Repeat with an artist and a playlist.
  Tap the preview to open the same item.
- **Proof.** `$S browser --app music screenshot --path captures/verify/<run>/after/music/browse/liked.png`
  on Liked songs, and save `$S cli -- music likes list` beside it.

## Gotchas

- Home waits up to a second for the personal shelves; when they fail it opens with `Recently added`
  and the tiles alone. Plays count as they land, so a shelf can appear or reorder while Home is open.
- An artist's page shows `album` artwork until an image is found or uploaded. Looking one up needs the
  internet and takes a moment, and the demo library's artists may have none anywhere, so upload one to
  see a banner.
- `Songs` needs `--exact` in the sidebar: `Liked songs` and each playlist's `<n> songs` hold the
  same word.
- Likes are per person: Mateo likes `Drifting Cargo`, and Aiko `Neptune` and `Naughty Waltz`.
- A mix tile's loading state lasts about 200 ms on a local stack: catch it in a recording, not a
  screenshot.
- An offline relaunch shows the saved Home, personal shelves included, for about 8 seconds, then
  `Your server is out of reach.` unless the phone holds downloads. Screenshot it the moment Home
  appears; the dev client spends a minute or two downloading the bundle first.
