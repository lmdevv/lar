# iOS simulator

The movies iOS app (`apps/mobile/movies`), or with `--app music` the music iOS app
(`apps/mobile/music`), runs on a simulator on the Mac `darwin` (set `MAC_HOST` for another Mac).
The app's JavaScript comes from a Metro on this machine; for the before side, Metro serves a main
checkout that `ios up` makes with `git worktree` under the side's state. The simulator reaches the
side as `localhost:<port>` through ssh forwards, so every address matches the side's public URLs.

`$S ios --help` lists `ios up`'s flags and the other `ios` commands. With `--no-sign-in`, a lane
whose driver opens the app itself, such as agent-device through T3's device tools, opens the
printed link (`open dev.lmdevv.lar.music --url <link>`). Both apps share one dev client cache per
native inputs; the music app's include its local native modules (`modules/`).

Read labels from `ios describe` before you tap; never guess coordinates.

## Gotchas

- On an iPad the tab bar sits at the top as a toolbar of radio buttons (`Home = 1 | RadioButton`),
  so look for those, not `Tab Bar`.
- AXe describes a point in portrait coordinates but taps in the screen's current ones, so in
  landscape a point from `ios describe` is not where `describe-ui --point` looks.
- `ios open` answers iOS's prompts through agent-device's `alert` command, which also reports the
  app's own sheets (such as Seasons). `ios matrix` therefore stops only on system prompts, which
  end in a question or ask for permission. Compare two matrices only when both ran the same
  `--screens` list: a screen opened after a sheet can open inside it.
- iOS's own sheets, such as `Save Password?`, aren't in `ios describe`, which lists the app's
  elements only. When taps stop doing anything, take an `ios shot` and look.
