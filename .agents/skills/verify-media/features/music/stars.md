# Star ratings

A person gives a song 1 to 5 stars from its menu or from Now Playing, changes them, and clears them
by choosing the same star again. Only that person sees them, and likes stay as they were. The CLI
reads and sets the same rating.

## Sub-features

- `stars-menu` shows five stars under `Like` in a song's menu, which stays open to show the choice.
- `stars-now-playing` shows five stars under the song's artist in Now Playing, on desktop and phone.
- `stars-keyboard` rates from the menu with the arrow keys and Enter, and leaves Space to the player
  on a star in Now Playing.
- `stars-private` keeps a rating from everyone else, admins included.
- `stars-refused` takes a refused rating back and says why.
- `stars-cli` reads and sets a rating with `lar music stars get` and `lar music stars set`.

## How to get to it (user POV)

- Web: a song's `More actions for <title>` button, or a right-click on its row.
- Web: `Open Now Playing` in the player bar, or the key `f`.
- Terminal: `lar music stars get --track-id <id>` and `lar music stars set --track-id <id> --stars 4`.

## Driving it with verify-media

Preconditions:

- `$S doctor` passes, and the side holds the demo library. A fresh side holds no ratings.

- **Menu.** Open `Prisma` from `/albums` as in [Playback](./playback.md), then run
  `$S browser --app music click --role button --name "More actions for Decapod" --in main`. The
  group `Rate Decapod: not rated` holds five stars. Run
  `$S browser --app music click --role menuitemradio --name "4 stars"`: the group reads
  `Rate Decapod: 4 stars`, and four stars are filled.
- **Keyboard.** With the menu open, `press --key ArrowLeft` and `press --key Enter` make it
  `Rate Decapod: 3 stars`.
- **Now Playing.** Play the album and run
  `$S browser --app music click --role button --name "Open Now Playing"`. The dialog `Now Playing`
  holds the group `Rate <title>: …` with five buttons. Click `5 stars`, then `press --key Space`:
  the song pauses and the rating stays.
- **Private.** `$S cli -- music stars get --track-id <id>` prints `{"stars":3}`, and the same with
  `--as mateo`, an admin, prints `{"stars":null}`.
- **Refused.** `$S cli -- music stars set --track-id <id> --stars 6` exits 2 and changes nothing.
- **Clear.** Click the star that is the rating, or run
  `$S cli -- music stars set --track-id <id> --stars null`.

## Gotchas

- The current star's name is `4 stars, your rating. Choose again to clear it`, so `--exact` with
  `4 stars` misses it.
- `browser click` leaves the menu open. `press --key Escape` before the next page action.
