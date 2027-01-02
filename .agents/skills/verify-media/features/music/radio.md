# Internet radio

A household member listens to live internet radio beside their library: they find a station in
Search, preview it, save it, or add a stream's address by hand, and play it from the Radio page. The
player shows `Live` and the song the station reports, with no seek bar and no next song, and gives
the queue back when asked. A station is private until its owner shares it with the household.

## Sub-features

- `radio-find` lists stations from Radio Browser in Search, by words or by `Jazz`, `Ambient`, `Soul`,
  and `Indie`.
- `radio-preview` plays a station before it is saved, and saves it from the player.
- `radio-add` adds a station from a stream's address, with a name and artwork.
- `radio-library` lists the saved stations, all, favorites, or recent, as covers or a list.
- `radio-play` plays a station with the song it reports, and `Return to queue` goes back to the songs.
- `radio-now-playing` fills the screen with the station.
- `radio-share` lets the household listen to a station, or edit and remove it too.
- `radio-restricted` keeps radio from people whose restrictions limit libraries or hide explicit music.
- `radio-cli` does the same with `lar music radio`.

## How to get to it (user POV)

- Desktop web: `Radio` in the Library sidebar, or the keys `g r`. On a phone the sidebar opens from
  the button `Show sidebar`.
- Search, with `Radio` picked under `Search in`, which `Find stations` on the Radio page opens.
- The command menu, which searches saved stations and Radio Browser directory hits beside songs.
- iOS app: `Radio` under Library, and Search.
- Terminal: `lar music radio list|get|recent|play|create|update|share|favorite|remove|test`, and
  `lar call media.radioDirectory.search`.

## Driving it with verify-media

Preconditions:

- `$S doctor` passes. The seed has no stations.
- The host reaches the internet: the directory is Radio Browser and the streams are the stations' own.
  `$S cli -- call media.radioDirectory.search --query jazz --limit 3` prints stations when it does.

- **Find.** Run `$S browser --app music open "/search?scope=radio"`. Under the heading `Explore
  stations` are the buttons `Jazz`, `Ambient`, `Soul`, and `Indie`. Run
  `$S browser --app music fill --role searchbox --name "Search stations" --value "Radio Swiss Jazz"`:
  the heading `Radio Browser` heads a list whose rows have the buttons `Preview <station>` and
  `Save <station>`, with the country, codec, and bitrate.
- **Preview and save.** Run `$S browser --app music click --role button --name "Preview Radio Swiss
  Jazz (AAC 192)"` and `$S browser --app music wait-audio --advance 3`. The region `Player` reads
  `Live` (plus `Preview` on viewports 640px and wider), and has `Save preview`, `Pause`,
  `Return to queue`, `Sleep timer`, and `Full screen`, with no seek slider. Click `Save preview`,
  or the row's `Save <station>`: `$S cli -- music radio list` lists the station with
  `"shared": false`. Saving a playing preview immediately switches the player to the saved station
  and keeps playing live, so click `Return to queue` (or `Pause`) if you want the station stopped
  before checking `Play <station>` on `/radio`.
- **The Radio page.** Run `$S browser --app music click --role link --name Radio --exact --in navigation=Library`.
  The region `Your stations` holds the choices `All stations`, `Favorites`, and `Recent`, the button
  `Show list` (then `Show covers`), and for each station `Play <station>` (or `Pause <station>`
  with `Playing` if still live from saving a preview), `Favorite <station>`, and
  `More actions for <station>`, with `Private` under its name. Favorite it and pick `Favorites`: it
  stays, and the CLI's list shows `"favorite": true`.
- **Play.** If stopped, click `Play <station>` and run `$S browser --app music wait-audio --advance 3`.
  The row reads `Playing` with `Pause <station>` and the song the station reports, and
  `$S cli -- music radio recent` lists the station first.
- **Now Playing.** Click `--role button --name "Open Radio Now Playing"`. The dialog `Radio Now
  Playing` has the song as its heading (or the station's name when no ICY title is reported),
  `Pause`, `Return to queue`, `Sleep timer`, and the group `Radio volume`. `Exit full screen` or
  Escape closes it.
- **Return to the queue.** With a queue behind it, click `--in region=Player --role button --name
  "Return to queue"` (or press `Shift+Q`): the station stops and the song the queue held is back,
  paused, with its seek slider.
- **Add by address.** Click `--in main --role button --name "Add station"`. The dialog `Add
  station` has the fields `Station name` and `Stream URL` (an HTTP or HTTPS stream, or an M3U, PLS,
  or ASX playlist) and the file-input label `Add artwork`; `Save station` stays disabled until both
  fields are filled. `More actions for <station>`, then `Edit station`, keeps `Stream URL` optional
  (leave blank to keep the current stream) and offers `Change artwork` / `Remove artwork` when
  artwork is set.
- **Share.** `More actions for <station>`, then `Household access`, opens `Share <station>` with
  `Household can listen` and `Household can edit and remove` (plus `Make private` once shared).
  Click `Household can listen`: `$S cli --as aiko -- music radio list` then lists the station with
  `"shared": true` and `"canEdit": false`.
- **Restricted people.** The kid's account hides explicit music (`hideExplicitMusic`): `$S cli --as
  kids -- music radio list` prints an empty `page` even after the share, and `$S cli --as kids --
  music radio create --name x --url https://example.com/x.mp3` exits 4 with `Only unrestricted
  household accounts can manage radio stations`.
- **iOS.** After `$S ios up --app music`, open Library, then `Radio`: the same three choices, `Find
  stations`, `Add station`, and `Show station list`. Tap a station and read the player with
  `$S ios describe`.
- **Remove.** `More actions for <station>`, then `Remove station`, asks `Remove <station>?`; confirm,
  or run `$S cli -- music radio remove <station-id>`. The list goes back to `Find stations in Search
  or add a stream URL.`
- **Proof.** `wait-audio` output while the station plays, `$S browser --app music screenshot --path
  captures/verify/<run>/after/music/radio/playing.png` on the Radio page, and the CLI's list beside it.

## Gotchas

- A full page load (`open`) stops the station and leaves no player bar when the queue is empty. Move
  with the sidebar's links while it plays.
- Several rows of a search can carry one station name, at different bitrates. Pick with `--nth`, or
  search for a name that is one of a kind.
- `audio` prints `"source":"none"` for a station, and no requests. Judge it by its seconds.
- A preview is not a play: it joins neither `Recent` nor the listening history until it is saved.
- A station can be off the air or slow. Try another before you call it a bug.
- Shortcuts for a station differ from a song's: `t` opens the sleep timer, `m` mutes it, Shift+S
  saves a preview, and Shift+Q returns to the queue.
- Radio is unavailable to guests (on the web, `/music/radio` returns `404` on the guest door and
  redirects to `/music/guest` on the household origin) and cannot be tuned while in a Jam or
  casting.
- A screenshot holds a station's name and logo, which belong to the station. Pick a public broadcaster
  for evidence on a PR.
