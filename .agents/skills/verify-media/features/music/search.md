# Search

Search finds songs, albums, and artists in the user's libraries as they type, and radio stations,
ignores accents, and shows a top result with the title as tagged. The CLI returns the same matches.

## Sub-features

- `search-open` opens search from the sidebar or the `/` key.
- `search-match` lists matches for a query, with a top result.
- `search-accents` matches `doppelganger` to `Doppelgänger` and shows the original title.
- `search-scope` narrows the results to `Songs`, `Albums`, `Artists`, or `Radio`.
- `search-command-menu` opens `Command menu` with `ControlOrMeta+k` (or `Open the command menu`) to
  jump to songs, albums, artists, playlists, saved or Radio Browser stations, and app screens.
- `search-cli` returns matches from the terminal.

## How to get to it (user POV)

- Desktop web: `Search` in the Library sidebar, `/` with focus outside a field, or `Open the
  command menu` (`ControlOrMeta+k`).
- Phone web: `Open the command menu` in the top bar, or `Show sidebar`, then `Search`.
- Terminal: `lar music library search <query>`.
- iOS app: the search button beside the tab bar (or `Search` in the iPad sidebar), with `Show`
  tabs (`All`, `Songs`, `Albums`, `Artists`, `Radio`), `Recently played`, and `Recently searched`.

## Driving it with verify-media

Preconditions:

- `$S doctor` passes, and the side holds the demo library.

- **Shortcut.** From the home page, run `$S browser --app music open /`, `$S browser --app music press --key /`, and
  `$S browser --app music wait --url /search`. The search field has focus.
- **Accents.** Run `$S browser --app music fill --role searchbox --name "Search your library" --value doppelganger`, then
  `$S browser --app music wait --role heading --name "Top result"`. Then
  `$S browser --app music text --css "main section" --nth 0` prints `Top result`, `Doppelgänger`, and
  `Song · Doc & Lena Selyanina`.
- **Scope.** First fill an album-matching query such as `Vienna` (`doppelganger` matches only a
  song, so `Albums` with `doppelganger` shows `Not in your library`), then run
  `$S browser --app music click --role radio --name Albums --exact --in "radiogroup=Search in"`:
  only albums stay. `Radio` (omitted for guests; restricted members search only saved stations)
  changes the field to `Search stations` and searches saved stations and Radio Browser
  ([Internet radio](./radio.md)).
- **Command menu.** From `/`, run `$S browser --app music press --key ControlOrMeta+k`, wait for
  `--role dialog --name "Command menu"`, fill its `--role combobox` with `Vienna`, wait for
  `--in "dialog=Command menu" --role option --name "Vienna Blue" --nth 0` (both the album and its
  title track match `Vienna Blue`), and press `Enter` to open `Vienna Blue`.
- **CLI.** Run `$S cli -- music library search doppelganger`. Exit code `0`, and `tracks[0].title` is
  `Doppelgänger` on the album `Vienna Blue`.
- **Proof.** Run `$S browser --app music screenshot --path captures/verify/<run>/after/music/search/accents.png` and
  `$S browser --app music snapshot --in main --path captures/verify/<run>/after/music/search/accents.aria.txt`.

## Gotchas

- The search field is the searchbox `Search your library`, on desktop and on a phone, and `Search
  stations` while `Radio` is picked.
- Results update as you type. Wait for `Top result`, never sleep.
- `/` types a slash when a field has focus. Press it from a page with focus outside fields.
