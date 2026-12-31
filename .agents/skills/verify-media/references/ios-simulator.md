# iOS simulator

`S` stands for the helper, `.agents/skills/verify-media/scripts/verify-media.sh`; run every command from the repo root.

## Setup

The movies iOS app (`apps/mobile/movies`), or with `--app music` the music iOS app
(`apps/mobile/music`), runs on a simulator on `darwin` (set `MAC_HOST` for another Mac). Both sign
in to the core through the media server's sign-in boundary. The music app needs an image
with the music client (`music_core`). The app's JavaScript comes from a Metro on this machine. For the before side, Metro serves a main checkout that `ios up`
makes with `git worktree` under the side's state. The simulator reaches the side as
`localhost:<port>` through ssh forwards for Lar's one port and Metro, so every address
matches the side's public URLs.

```sh
$S ios up [--side S] [--app movies|music] [--device "iPhone 17 Pro"] [--udid ID] [--light] [--source DIR] [--no-sign-in] [--js dev|production]
```

`--js production` has Metro serve production JavaScript (`expo start --no-dev --minify`): no
React development checks, minified, as a release build runs it, though Hermes still compiles it
from source at each launch. Measure timings with it; the default, `dev`, runs several times
slower.

`--udid ID` installs and runs the app on a simulator someone else keeps, such as one T3's device
tools opened, instead of making one; `ios down` then leaves that simulator alone. `--no-sign-in`
stops once the dev client is installed and Metro runs, and prints the dev client's link to open,
for a lane whose driver opens the app and signs in itself, such as agent-device through T3's device
tools (`open dev.lmdevv.lar.music --url <link>`). Both apps share one dev client cache per native
inputs; the music app's include its local native modules (`modules/`).

`--source DIR` has Metro serve another checkout's JavaScript, such as a PR's worktree, against
this side's server, so one stack verifies several app branches with this checkout's tooling.

`ios up` needs the side to be up with setup, and it stops before anything else when the Mac has
less than 3 GB free, or 10 GB when it must build the dev client. It does these steps in order:

1. It forwards Lar's port and Metro's to the Mac.
2. It starts Metro.
3. It creates and boots the simulator `media-verify-<run>-<side>`, in dark mode unless `--light`.
4. It installs the dev client. The build is named for the app's native inputs (`app.json`, its
   `package.json`, the lockfile, the asset names, and the music app's `modules/`, their code
   included, so a Swift change builds a new one) and lives at
   `~/media-ios/dev-client-<hash>`
   on the Mac, so every run and worktree with the same inputs installs the same build. When none
   matches, it syncs this checkout to `~/media-ios/verify-<run>`, runs `expo prebuild` there,
   and builds, which takes several minutes.
5. It turns off the dev client's own UI (its first-launch introduction, its floating button, and
   the gestures that open its menu), so screenshots show only the app.
6. It opens the app on Metro, connects to the side's server, and signs in as Lucía with her
   username and password (the music app: Connect to your server, the address, then Username,
   Password, and Sign in). Switching person is signing out, then
   `ios sign-in --as <person>`. A new simulator's first sign-in brings up iOS's `Save Password?`
   sheet over the app; `ios up` and `ios sign-in` answer `Not Now`.

It prints `ready: ios <side> on simulator <udid>` when the app shows Home. 

## Commands

| Command                                          | Does                                                    |
| ------------------------------------------------ | ------------------------------------------------------- |
| `ios describe`                                   | Prints the screen's accessibility tree: `label = value \| type #id \| x,y wxh` |
| `ios find <label>`                               | Prints where `ios tap --label` would tap, or fails when it's off screen |
| `ios tap --label L` or `--id ID` or `-x X -y Y`  | Taps an element by its exact accessibility label or id, or a point |
| `ios type <text>`                                | Replaces the focused field's text by pasting            |
| `ios sign-in [--as P]`                           | Connects and signs in as Lucía, or person P, from the welcome or sign-in screen |
| `ios swipe <x1> <y1> <x2> <y2>`                  | Swipes, in points                                       |
| `ios wait <label> [seconds]`                     | Waits until the label appears in the tree               |
| `ios shot <path.png>`                            | Saves a screenshot                                      |
| `ios record start <path.mp4>`, `ios record stop` | Records the screen to an H.264 MP4                      |
| `ios appearance light\|dark`                     | Switches the system appearance                          |
| `ios doctor`                                     | Checks the forwards, Metro, the simulator, and that the Mac reaches the web app and Convex |
| `ios offline on\|off`                            | Cuts the app off from its server, or brings it back, and leaves the app and Metro running: for a download that plays offline. `off` also restarts a forward that died |
| `ios orientation portrait\|landscape`            | Turns the simulator and checks the app's window turned  |
| `ios open <path>`                                | Opens an app path with the running app's scheme (`movies://` or `music://`), such as `/title/<id>` or `/jam/<link>`, and accepts iOS's `Open in` prompt |
| `ios matrix --out DIR [--orientations portrait,landscape] [--screens a,b]` | Movies app only. Screenshots each screen a layout change reaches, in each orientation, as `<device>-<orientation>-<screen>.png` |
| `ios timings [--runs N] [--out DIR] [--record]`  | Times N cold launches, each opening the records `timing_opens` names twice, then prints each metric's median, spread, and hitched samples from the `App.*` records the server received, and both machines' load; `--record` also records the screen to check the marks against (see [App timings](./app-timings.md)) |
| `ios force-error fatal\|rejection\|synthetic\|bundle\|forged` | Throws in the running app, to check what it reports (see [Fault injection](./fault-injection.md#errors-in-the-ios-apps)) |
| `ios down`                                       | Removes this side's simulator, Metro, and forwards      |

Read labels from `ios describe` before you tap; never guess coordinates. A label is the whole
accessibility label. When several elements share a label, `ios tap --label` picks a field or
button over plain text. It taps only an element whose centre is on screen: a row that scrolls
sideways lists cards past the edge too, so swipe the row first (`ios swipe 350 729 80 729` on an
iPhone 17 Pro's Continue Watching). Every tap is a touch held for 0.15 s, since AXe's instant
tap misses the tab bar. Every `ios` command takes `--side S`.

## Gotchas

- The simulator shares the Mac's network. `localhost` there is the Mac, reached through the ssh
  forwards. Without them the app can't reach the server.
- Metro started with `CI=1` stops watching files, and the app keeps the old bundle. `ios up` does
  not set it; don't add it.
- `ios type` pastes through the simulator's pasteboard and replaces the field's text: AXe's own
  typing drops characters in the app's fields. Any text works, accents and emoji included. The app sees
  one paste, not key presses, and the text stays on the simulator's pasteboard afterwards.
- `ios record` captures the whole screen at device resolution. `evidence publish` shrinks a clip
  over 10 MB to 720 pixels wide; keep iOS clips under a minute.
- agent-device's `record stop` through T3's device tools can fail on a recording over about 40 MB
  (`Remote artifact download timed out`, or `aborted`) after the recording itself finished. The
  clip is at `/private/tmp/agent-device-recording-*.mp4` on the Mac: copy it with `scp`, then
  delete it there.
- The Mac's disk is nearly full. A dev client build takes about 7 GB there (3 for the synced
  checkout, 4 for the build, deleted once the app is copied out). `down --purge` frees the
  checkout and this checkout's dev client, which other runs with the same native inputs share.
- On an iPad the tab bar sits at the top as a toolbar of radio buttons (`Home = 1 | RadioButton`),
  so look for those, not `Tab Bar`. Pick a size with `ios up --device`, such as `"iPad mini (A17
  Pro)"` or `"iPad Pro 13-inch (M5)"`, and run `ios matrix` once per device: one side holds one
  simulator, so `ios down` and `ios up --device` again for the next size. The shared dev client
  makes that about a minute.
- AXe describes a point in portrait coordinates but taps in the screen's current ones, so in
  landscape a point from `ios describe` is not where `describe-ui --point` looks.
- `ios open` answers iOS's prompts through agent-device's `alert` command, which also reports the
  app's own sheets (such as Seasons). `ios matrix` therefore stops only on system prompts, which
  end in a question or ask for permission. Compare two matrices only when both ran the same
  `--screens` list: a screen opened after a sheet can open inside it.
- iOS's own sheets, such as `Save Password?`, aren't in `ios describe`, which lists the app's
  elements only. When taps stop doing anything, take an `ios shot` and look.
