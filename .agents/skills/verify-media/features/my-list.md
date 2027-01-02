# My List and Continue watching

Each person keeps their own My List and their own watching. Web Home shows
`Continue watching for <name>` (display name, or username when none is set; iOS shows
`Continue Watching`) with a resume card for a title
stopped partway and a next-episode card for a show, and the `My List` page and row hold the titles
they saved.

## Sub-features

- `list-add` adds a title to My List from its page, and `list-remove` takes it off.
- `list-page` shows My List at `/my-list` with a title count.
- `continue-resume` shows a half-watched title with the time left and the share watched.
- `continue-next` shows a show's next episode after the watched ones.
- `continue-cli` reads the same rows with `lar movies history continue-watching` and
  `lar movies my-list list`.

## How to get to it (user POV)

- A title's page: `Add to My List` (`l` shortcut), which then reads `Remove from My List`
  (pressed); card right-click menus also offer `Add to My List` / `Remove from My List`.
- `My List` in the `Sections` navigation (`g l` shortcut, or `My List` in the command menu), and
  Home's `My List` row with its `See all My List` link (visible text `See all`).
- Home's `Continue watching for <name>` row (each card also has a `More info about <title>` link).
- Movies iOS app: Home's `Continue Watching` and `My List` rails, a title's hero or `More` sheet,
  and `Profile and Settings`, then `My List` (with `All`/`Movies`/`Shows` chips and an undo bar).
- Terminal: `lar movies history continue-watching`, `lar movies my-list list`,
  `lar movies my-list add --title-id <id>`, `lar movies my-list remove --title-id <id>`, and
  `lar movies history mark-watched` / `mark-unwatched`.

## Driving it with verify-media

Preconditions:

- `$S doctor` passes, and the side holds the seed. Aiko hasn't played anything since `up`.

- **Continue watching and proof.** Run `$S browser sign-in --page aiko --username aiko` and
  `$S browser snapshot --page aiko --in region="Continue watching for aiko"`. It holds
  `Resume Pioneer One · S1:E3` (`Next · Alone in the Night`) and `Resume Elephants Dream`
  (`5m left 50% watched`). Capture proof before playing anything:
  `$S browser screenshot --page aiko --in region="Continue watching for aiko" --path captures/verify/<run>/after/my-list/continue.png`
  and save `$S cli --as aiko -- movies history continue-watching` beside it.
- **CLI view.** `$S cli --as aiko -- movies history continue-watching` lists `next` for
  `Pioneer One` with episode 3 `Alone in the Night`, and `resume` for `Elephants Dream`.
- **My List page.** Run `$S browser open --page aiko /my-list`. It reads `3 titles`, with a
  `Playlists` link and the links `Caminandes 2013`, `Tears of Steel 2012 · 12m`, and
  `Sintel 2010 · 15m`.
- **Add.** As Lucía on `main`, open Big Buck Bunny's page (see [Browse](./browse.md)) and run
  `$S browser click --role button --name "Add to My List" --in main`. The button becomes
  `Remove from My List` `[pressed]`, and `$S cli -- movies my-list list` includes `Big Buck Bunny`.
- **Remove.** Run `$S browser click --role button --name "Remove from My List" --in main`. The
  button reads `Add to My List` again, and `$S cli -- movies my-list list` no longer includes it.
- **Next episode.** Return Aiko to Home (`$S browser open --page aiko /`), then run
  `$S browser click --page aiko --role link --name "Resume Pioneer One" --in region="Continue watching for aiko"`
  and `$S browser wait-video --page aiko --past 3 --timeout 60000`. The player reads
  `Pioneer One S1:E3 Alone in the Night`, and the URL carries that episode's `episodeId`.

## Gotchas

- Watching anything as Aiko changes her row: the played title moves to the front, and a finished
  episode moves the next card on. Take the row's proof before you play from it.
- My List and progress are per person. The kid user `kids` has its own, empty, list.
- The row's cards are links named `Resume <title>`, even for a next episode that hasn't started.
- Mateo's My List holds `Cosmos Laundromat: First Cycle`, to compare with Aiko's.
