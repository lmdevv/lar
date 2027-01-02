# Playlists

A user creates a playlist, adds, reorders, and removes songs, edits its name and description,
shares it with household members or by server link (or leaves a shared one), and deletes it. The
sidebar, iOS app, and CLI follow each change.

## Sub-features

- `playlist-create` creates a playlist with the `n` key, the sidebar or `/playlists` `New playlist`
  button, or the command menu (optionally seeded with the current queue, liked songs, or a song).
- `playlist-add` adds a song from its `More actions` menu or empty-playlist inline search.
- `playlist-reorder` reorders songs in a playlist via drag handle (`Move <title>`) or keyboard
  `ArrowUp`/`ArrowDown`.
- `playlist-remove` removes a song from the playlist.
- `playlist-rename` edits the playlist's name and description from `Edit details…`.
- `playlist-share` shares a playlist by person (`Can view` / `Can edit`) or server link
  (`Anyone on this server`), lists shared playlists under `Shared with you`, and lets a recipient
  leave (`Leave playlist…`).
- `playlist-delete` deletes an owned playlist.
- `playlist-cli` lists, edits, reorders, and shares playlists from the terminal.

## How to get to it (user POV)

- Desktop web: `New playlist` in the sidebar or on `/playlists`, `n` with focus outside a field, or
  `New playlist` in the command menu. Phone web opens the sidebar with `Show sidebar`.
- A song row's `More actions for <title>` menu (or collection menu), then `Add to playlist`; an
  empty playlist also has inline `Search your library to add songs`.
- A playlist's header `Share` button and `More actions for <name>` menu (`.` shortcut, or
  right-click in sidebar): `Edit details…`, `Share…`, `Delete playlist…`, or `Leave playlist…`.
- Music iOS app: the `Playlists` tab (`Yours` / `Shared with you`, `New playlist`), a playlist's
  `Playlist actions` and `Add songs`, and a song's `Add to playlist`.
- Terminal: `lar music playlists list|shared|get|items|create|update|remove|add-tracks|remove-item|move-item|sharing|share|unshare|visibility`.

## Driving it with verify-media

Preconditions:

- `$S doctor` passes, and `$S cli -- music playlists list` has no playlist named `Road trip`.

- **Create.** Open an album so focus is outside fields: `$S browser --app music open /albums`,
  `$S browser --app music click --role link --name "Vienna Blue" --in main --nth 0`, and
  `$S browser --app music wait --role heading --name "Vienna Blue"`. Then run `$S browser --app music press --key n`,
  `$S browser --app music wait --role dialog --name "New playlist"`,
  `$S browser --app music fill --label Name --exact --value "Road trip"`,
  and `$S browser --app music press --key Enter`. The heading `Road trip` appears, and
  `$S cli -- music playlists list` lists it with `"trackCount": 0`.
- **Add.** Go back to the album with `$S browser --app music open /albums` and the album click above. Hover the
  row with `$S browser --app music hover --role row --name Doppelgänger --in main`, then run
  `$S browser --app music click --role button --name "More actions for Doppelgänger" --in main`,
  `$S browser --app music click --role menuitem --name "Add to playlist"`, and
  `$S browser --app music click --role menuitem --name "Road trip"`. The text `Added to Road trip` appears.
- **Remove.** Open the playlist with
  `$S browser --app music click --role link --name "Road trip" --in navigation=Library`, run
  `$S browser --app music hover --role row --name Doppelgänger --in main`,
  `$S browser --app music click --role button --name "More actions for Doppelgänger" --in main`,
  and `$S browser --app music click --role menuitem --name "Remove from this playlist"`.
  The text `Let's find something for this playlist` appears.
- **Rename and share.** Run `$S browser --app music click --role button --name "More actions for Road trip"`,
  `$S browser --app music click --role menuitem --name "Edit details…"`,
  `$S browser --app music fill --label Name --exact --value "Night drive"`, and
  `$S browser --app music press --key Enter`. The heading `Night drive` appears. Click
  `--role button --name Share --in main` to toggle `Anyone on this server` or add a person
  (`$S cli --as aiko -- music playlists shared` confirms Aiko's view).
- **Delete.** Run `$S browser --app music click --role button --name "More actions for Night drive"`,
  `$S browser --app music click --role menuitem --name "Delete playlist…"`, and
  `$S browser --app music click --role button --name "Delete playlist"`. The URL ends in `/playlists`, the
  text `Deleted Night drive` appears, and `$S cli -- music playlists list` no longer lists it.
- **CLI.** `$S cli -- music playlists create "CLI probe"` prints its `playlistId`. With a song's id
  from `$S cli -- music library search wanderer` (`tracks[0].id`), run
  `$S cli -- music playlists add-tracks --playlist-id <id> --track-ids <song>`, which prints the new
  `itemIds`; `$S cli -- music playlists items <id>` lists `Wanderer`. Then
  `$S cli -- music playlists remove-item --playlist-id <id> --item-id <item>`,
  `$S cli -- music playlists update <id> --name "CLI probe 2"`, after which
  `$S cli -- music playlists list` shows that name with `"trackCount": 0`, and
  `$S cli -- music playlists remove <id>`.
- **Proof.** Screenshot each state with `$S browser --app music screenshot --path
  captures/verify/<run>/after/music/playlists/<step>.png`.

## Gotchas

- `n` typed while a field has focus goes into the field. On `/search` the field has focus, so
  open an album first.
- Row actions appear on hover. Hover the row before you click its `More actions` button.
- `Edit details…` and `Delete playlist…` end in an ellipsis character, not three dots.
