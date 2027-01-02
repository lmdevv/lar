# Browse and search

A user finds something to watch: Home's rows, the Movies and Shows grids, a title's page with its
details, cast, versions, and episodes, and search from the command menu, the search page, or the
CLI. Everything shown is limited to the libraries and ratings the person may see.

## Sub-features

- `browse-home` shows the featured title and the `Recently added`, `Shows`, and `Collections` rows.
- `browse-grid` lists the `Movies` and `Shows` pages with their genre, year, score, and sort filters.
- `browse-title` opens a title's page: rating, runtime, codecs, `Play`, `Add to My List`, and cast.
- `browse-episodes` lists a show's seasons and episodes on its page.
- `browse-extras` plays local bonus videos and lets editors change their labels, order and visibility.
- `browse-genre` lists a genre's movies and shows at `/genre/<name>`, and filters a grid by a genre
  chip.
- `browse-collection` lists a collection's titles at `/collection/<id>`.
- `curate-collection` lets someone with `movies:edit` and library edit/manage access make a
  collection, order it, pick its artwork, and delete it.
- `browse-person` lists a director's or actor's titles in the library at `/person/<id>`.
- `search-menu` finds a title from the command menu (`Search`).
- `search-page` finds titles on `/search`, with `All`, `Movies`, and `Shows` counts.
- `search-cli` finds titles with `lar movies titles search`.

## How to get to it (user POV)

- Desktop and phone web: the `Sections` navigation (`Home`, `Movies`, `Shows`, `My List`) and the
  `Search` button in the banner.
- Any poster opens `/title/<id>`. Its `Genres` links open `/genre/<name>`, and its `Directed by`,
  `Written by`, and `Starring` links open `/person/<id>`.
- Home's `Collections` row, or `See all` beside it for `/collections`, where a library editor has
  `New collection`. A collection's page has `Edit collection`.
- `/search?q=<words>` directly.
- Movies iOS app: Home, Search (`Explore` and `Popular in Your Library`), Title, Collections
  (`New Collection` / `Edit Collection`), Genre, and Person.
- Terminal: `lar movies titles search --query <words>`, `lar movies people search --query <words>`,
  `lar movies titles list`, `lar movies titles get --title-id <id>`,
  `lar movies collections list`, and `lar movies extras list`.

## Driving it with verify-media

Preconditions:

- `$S doctor` passes, and the side holds the demo library and the seed.

- **Home.** Run `$S browser open /` and `$S browser snapshot --in main`. It holds the regions
  `Recently added` (links such as `New Big Buck Bunny`), `Shows`, and `Collections`
  (`Blender Open Movies 5 titles`).
- **Grid.** Run `$S browser click --role link --name Movies --exact --in navigation=Sections`.
  The heading `Movies` reads `7 titles`, and each poster is a link such as `New Sintel 2010 · 15m`.
- **Title.** Run `$S browser click --role link --name "Sintel 2010" --in main` and
  `$S browser wait --role heading --name Sintel`. The page reads `2010 PG-13 15m 1080p H.264
  AC3 5.1 CC` and has the link `Play` and the button `Add to My List`.
- **Episodes.** Run `$S browser open /shows`, then `$S browser click --role link --name Caminandes --in main`.
  The region `Episodes` has the `Season` button (showing `Season 1 3 episodes`), `0 of 3 watched`,
  and one link per episode, starting `1 Llama Drama`. The page's `Play S1:E1` link starts the first.
- **Local extras.** Needs a custom writable `--library DIR` rather than the read-only demo library
  (which ships no extras and only Season 1 on its shows): place a trailer next to a film, an
  interview under a show's `Interviews` folder, and a featurette under `Season 01/Featurettes` on
  a 2-season show, then scan both libraries. Open the movie and show on Web and iOS. Check the
  trailer under Extras and the featurette under Season 1 extras. Change seasons and check that the
  featurette remains available with its season label. Stop halfway and compare Continue Watching
  and the parent's progress. Edit and hide a clip (`Edit extra` / `movies extras edit`), scan
  again, then restore it. A viewer sees only visible clips and has no Edit action.
- **Genre.** On `/movies`, `$S browser click --role button --name Animation --in main` leaves the
  heading `Movies` with `6 titles` and the chip pressed. On Sintel's page,
  `$S browser click --role link --name Animation --in main` opens `/genre/Animation`: the heading
  `Animation` reads `7 titles`, movies and shows together.
- **Collection.** On Home, `$S browser click --role link --name "Blender Open Movies" --in region=Collections`
  opens `/collection/<id>`: the heading `Blender Open Movies` reads `5 titles`, oldest first.
- **Curate a collection.** As Lucía open `/collections` and click `New collection`. In the dialog,
  `fill --label Name --value "Weekend picks"`, `fill --label "Add movies and shows" --value Sintel`, and
  click `Add Sintel · 2010`; add `Tears of Steel · 2012` the same way. `Move Tears of Steel up` changes
  the order and `Use artwork from Sintel` the picture. `Save collection` opens its page, with the
  heading, `2 titles`, and the titles in that order; `$S cli --as aiko -- movies collections list` lists
  it. Aiko's `/collections` shows it with no `New collection`. `Edit collection`, `Delete`, then `Delete
  collection` removes it and leaves the titles.
- **Person.** On Sintel's page, `$S browser click --role link --name "Colin Levy" --exact --in main`
  opens `/person/<id>`: the heading `Colin Levy`, and under `In your library` the links
  `[movies] Feature Test 2010 · Director` and `Sintel 2010 · Director`.
- **Command menu.** Run `$S browser click --role button --name Search --exact` and
  `$S browser type --value sint`. The dialog `Command menu` lists the option
  `Sintel Movie · 2010` under `Titles`, selected. `$S browser press --key Enter` opens its page
  at `/title/<id>`; `$S browser press --key Escape` closes the menu instead.
- **Search page.** Run `$S browser open "/search?q=steel"`. The searchbox reads `1 result`, the
  filters read `All 1`, `Movies 1`, `Shows 0`, and the region `Results` has
  `Tears of Steel Movie · 2012 · 12m`.
- **CLI.** Run `$S cli -- movies titles search --query cosmos`: one result, `Cosmos Laundromat: First Cycle`, with `"certification": "PG"`.
  `$S cli --as sam -- movies titles search --query sintel` prints `[]`.
- **Proof.** Run `$S browser screenshot --path captures/verify/<run>/after/browse/title.png` on
  the title page and `$S browser snapshot --in main --path captures/verify/<run>/after/browse/title.aria.txt`.

## Gotchas

- A grid poster's name carries its year and runtime (`Sintel 2010 · 15m`), and a Home row's
  carries `New` while the title is new. `--name Sintel --exact` matches neither; use a substring.
- A title without logo artwork renders an `<h1>` heading (uppercased when 12 characters or fewer,
  such as `SINTEL` or `CAMINANDES`); substring names match without regard to case, while `--exact`
  doesn't. A title that carries a logo image renders `<img alt="<name>">` with no `<h1>` heading.
- Title search matches titles, not plots: `llama` finds nothing, `caminandes` finds the show. The
  command menu and `lar movies people search` also match people.
- The command menu also lists actions and pages, so typed words can select an action. Read the
  option under `Titles` before you press `Enter`.
- A grid's default order, `Recently added`, follows the order the side scanned its files. Pick
  `$S browser click --role button --name Sort`, then `--role menuitemradio --name Name`, for an
  order that is the same on every side.
- A person's name is two links on a title's page, the credit line's and the cast row's
  (`Colin Levy Director`). `--exact` picks the credit line's.
- What a page lists depends on who is signed in: the kid and Sam
  see fewer titles, and a title they may not see reads `This title isn't here`.
