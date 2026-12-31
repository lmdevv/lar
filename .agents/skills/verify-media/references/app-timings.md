# App timings

`$S ios timings` measures how long the iOS apps take to launch and to open a screen. `S` stands for the helper, `.agents/skills/verify-media/scripts/verify-media.sh`; run every command from the repo root.

Both iOS apps report each cold launch, each open of a movies title or a music album, artist, or
playlist, and each unexpected error to `POST /api/app-events`, which writes `App.launched`,
`App.screenOpened`, and `Client.error` to the retained log (`@lar-media/mobile-core/app-events`).
`ios timings` reads those records back with `$S cli -- logs --grep App. --json`, so the numbers are
the ones the server received, and writes a pass folder, `captures/verify/<run>/<side>/app-timings/`
by default: `records.json`, the table as `timings.md`, `actions.tsv` (each launch and press with
the wall clock), `loads.tsv` (both machines' load), and `marks.ndjson` (each frame mark the app
wrote to the simulator's log, on the app's own clock).

Each timing has two ends, both refreshes the app's `LaunchClock` module saw through a frame mark
view laid over the content:

- **Content ready**: the first refresh after the content (not its placeholder) was committed and
  laid out, wherever it stood: under the splash screen, or partway through the push. Preloading
  on press or drawing a header from row data moves this one; later lanes watch it.
- **Content at rest**: the first refresh that shows the content in its place with the push over,
  faded in, and under no view such as the splash screen. A push's fixed length sets its floor, so
  it barely tells a fetched open from a kept one; it is the most the person can see.

All of them run on `CACurrentMediaTime`, the clock iOS stamps touches with. iOS gives no time at
which an ordinary frame was really shown, so each end also says whether it was **hitched**: its
callbacks skipped a refresh before it, or its callback ran past the refresh's target, so the app
was busy across a refresh and the frame can show a refresh or more after its target.
`marks.ndjson` gives each mark's two ends, when it entered the window (the commit of its content),
its gap, and how far past its target its callback ran. The table counts each metric's hitched
samples (drop or widen them), and a second table sets each screen's fetched and kept opens side
by side per end.

- **Cold launch**: the probe ends the app's process (`simctl terminate`) and opens it on Metro.
  Both metrics run from the process start the kernel records, an instant no screen recording shows:
  iOS's opening animation starts at the launch request, some tens to hundreds of milliseconds
  earlier, by a gap that varies. They end on Home's screen (loading or not) and Home's content
  (its rows and titles, not their artwork), each ready (committed, under the splash or not) and at
  rest (the splash gone).
- **Opens**: from the touch that ended the press to the opened screen's content ready, and to it
  at rest, no earlier than the native push's last frame. Each launch opens the
  same records, none asked for yet this launch; music then goes Back once and opens the artist
  again from its album; and after Back to Home each app opens the first record again. Each open
  reports its cache state, `fetched` (the screen asked for its content after it mounted) or `kept`
  (the SDK held it), and the table reports the two apart. The log names no record, so a slow
  sample is found by its screen and cache state, its time in `records.json`, and the probe's
  `actions.tsv`, which names what each press opened.

A cold launch on the dev client includes fetching the bundle from Metro through the ssh forward
(`bundle: "dev-server"` in each record), and the simulator runs on the Mac's CPU, so these are a
relative baseline to compare two builds by, never a phone's numbers. The Mac and this host are
shared, and load moves these numbers by more than most changes: each pass records both machines'
one-minute load at the start, before each launch, and at the end, and a pass over 0.4 per CPU on
the Mac or 0.5 on this host at any of them is **loaded**. `node .agents/skills/verify-media/scripts/app-timings.mjs compare
<app> <pass-1-dir> <pass-2-dir>` refuses a loaded pass, or one without `loads.tsv`, and prints why
instead of a difference (exit 3). Quiet is not enough for launches: two quiet passes of one build
on two simulators and Metro sessions moved the launch median 231 ms, while three passes on one
simulator spread 57 ms and opens moved under 10 ms either way. Compare runs made with the same
`--js` mode, device, and run count; to compare two builds, interleave their passes on one stack,
one simulator, and one Metro (`ios up --source <main checkout>`, then the branch, then main
again), discard every loaded pass, and trust a change only when it beats how far two quiet passes
of one build move.

`--record` checks the marks against the screen without the launch's zero, which no recording can
see. Within each launch, the app's own clock gives the time from Home's content mark to each open's
mark (`marks.ndjson`), and the recording gives the time between the same two frames; the two
differences share no zero point. `node .agents/skills/verify-media/scripts/app-timings-truth.mjs sheets <dir>` cuts a
storyboard of each launch and press from `truth.mp4`, every frame that changed with its time in the
recording; `frames <truth.mp4> <out.png> <seconds>...` cuts a closer look at chosen frames;
`settle <dir>` finds, per press, the first frame from which the opened screen stands within a pixel
of where it rests (`settled.tsv`, `rest_s`). Read off each launch's first frame showing Home's
content and, per open, the first frame showing its content at rest (`rest_s` for a kept open, whose
content slides in with its screen; for a fetched one, the later of `rest_s` and the frame its
content appears), write them to `truth.tsv` in the pass folder (`launch`, `open`, `home_s`,
`open_s`), and run `node .agents/skills/verify-media/scripts/app-timings-truth.mjs judge <dir> [frame-ms]`. A later lane
compares main and branch with the same marks, so a steady offset cancels: every open with no
hitched mark must agree within three frames (50 ms), and the table gives each screen and cache
state's spread. A push holds the screen 2 px from rest for about 65 ms before it snaps into
place, so a mark mounted mid-push can land in that hold, up to three frames early. Content ready
has no frame to compare with during a slide; `judge` checks it against the log instead: never
after rest, and a frame or two after the commit that mounted the content.
