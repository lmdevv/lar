# Fault injection

`S` stands for the helper, `.agents/skills/verify-media/scripts/verify-media.sh`; run every command from the repo root.

Some behavior shows only when something breaks: a stream that fails or stalls, an app that throws, a
server out of reach. These recipes break it on purpose. They reach inside the side's container or
the running app, which no user can do, so **the fault is setup, never proof**. Prove what the person
then sees and does the usual way, through the UI, the CLI, or the simulator, and say in the evidence
which fault was in place. Take a fault away before you run a feature's ordinary recipe, or use a
fresh side.

## ffmpeg faults

Put a wrapper in front of the side's ffmpeg, in its container `media-verify-<run>-<side>-lar-1`
only. The wrapper is a shell script at `/run/verify-fault/ffmpeg`, owned by `lar`, with
`FFMPEG_PATH=/run/verify-fault/ffmpeg` appended to `/run/lar/media.env` and the media service
restarted (`/command/s6-svc -r /run/service/media`, then wait for `/api/health`).
`/run/verify-fault/mode` holds a mode on its first line and a piece of a source path on its second;
an empty file, or a run whose arguments name no such path, goes straight to `/usr/bin/ffmpeg` with
`exec`.

- `fail` prints `verify-fault: injected ffmpeg failure` and exits 1 before the first byte.
- `stall` adds `-readrate 1 -readrate_initial_burst 4` before each `-i`, runs ffmpeg in the
  background with `pipe:3` inherited, stops it with `SIGSTOP` 6 seconds in, and continues it 8
  seconds later. It forwards `SIGTERM` so the service can still end the run.

Each matched run appends a line to `/run/verify-fault/runs.log`. Empty the mode file when you're
done; `$S down` removes the container with all of it.

A song played earlier on the side is kept as a finished file, which plays without ffmpeg, so choose
one nobody has played there. Play a song of another album each time, so the queue's next song is not
one you broke. Then read the start with the `Diagnostics` step of
[Music playback](../features/music/playback.md):

- `fail` on `Drifting_Cargo`, then the `Frightening Freighters EP` album's `Play`: the timeline
  joins two playbacks, `#1` and `#2`: `request-failed` (`Transcode to fmp4-flac failed;
  answered 502`), `player-error` (`mse fatal error unsupported: The stream answered 502`),
  `recovery` (`Recovery: html-audio`), then `#2`'s `Stream requested: original (bytes=0-)` and
  `startup`. Either playback id prints the same timeline.
- `stall` on `wrist_watch`, then the `translations ep` album's `Play`: the audio stops near 0:07
  for about 7 seconds, and the timeline has `buffering-started` and `buffering-ended`
  (`Stalled 6.8 s, then playing again`).
- `fail` on a song the browser can't play as stored, such as a WMA: write one into the side's
  fixtures folder (`ffmpeg -f lavfi -i sine=duration=40 -ac 2 -c:a wmav2 -metadata
  title="Fault Probe" <state>/fixtures/faults/fault-probe.wma`, `chmod -R a+rX`), add
  `/media/verify-fixtures/faults` as a Music library as in
  [Music library](../features/music/library.md), and play it from `/search`. The player bar says
  `Couldn't play this song`, and the timeline ends with `unplayable` (`Gave up on the song: every
  way the player tried to play the song failed`).

`$S cli --as mateo` reads the same timelines as an admin; `$S cli --as aiko` exits 5 with `No
playback records`. A ticket renewal needs a ticket that runs out while the song plays, which takes
hours, so the player tests cover it.

## Errors in the iOS apps

`$S ios force-error fatal|rejection|synthetic|bundle|forged` throws inside the running app through
Metro's inspector, so it needs the app on Metro from `ios up`. It checks what the app reports and
where the report's frames point.

To see a forced error arrive: `ios force-error rejection`, then the Home button, which sends the
batch; and `ios force-error fatal`, which ends the app or shows its error screen with the report
saved, then `ios up`'s link again (or `ios timings --runs 1`) to launch it, which sends the saved
report after Home's first frame. A report carries only numbers and members of sets fixed in the
code: its class from a fixed list, the route pattern from the app's route list, and each frame as
`{ source, line, column }`. The `fatal` and `rejection` errors' text names a made-up person, title,
file, and server (`PRIVATE` in `app-force-error.mjs`); `synthetic` renames its error to a made-up
person and puts a title, a file, and a host in its stack (`SYNTHETIC`); `$S cli -- logs --grep
<word> --json` finds none of them. `forged` rejects with six look-alikes of an SDK error, each with
an SDK tag and its own request id (`FORGED`): its reports name them `NotAnError`, `Other`, or
`TypeError`, never `TransportError`, and the log holds none of the ids. `bundle` rejects from inside
Metro's module loader, so its top frames are positions in the bundle: `$S cli -- logs --grep
Client.error --json | node .agents/skills/verify-media/scripts/symbolicate.mjs <map>` turns them into source lines, with Metro's
map of the bundle it served (the bundle's address with `.map` in place of `.bundle`) or, for a
release build, `main.jsbundle.map` from `scripts/ios-release-bundle.sh` at the release's tag. A
report goes out only under the account that was signed in when it happened; a sign-out or another
account drops it.

## No server

- **iOS.** `$S ios offline on` cuts the app off from its server and leaves the app and Metro
  running; `$S ios offline off` brings the server back. It stands in for a phone that left home, so
  it is the setup for a download that plays offline ([Downloads](../features/downloads.md)).
- **A container that went away.** `docker stop media-verify-<run>-<side>-lar-1`, then `docker start`
  with the same name, is a server restart as an owner would do it. The data stays.
- **Docker network changes.** `scripts/check-network.mjs` makes a bridge container stop while a
  browser waits on requests, to check the browser's isolation; see
  [Helpers](./helpers.md#network-view).

## Back-dating an album for "Never played"

A fresh side's demo albums were just scanned, whereas Music Home's `Never played` shelf lists
unplayed albums added 14 or more days ago. When verifying that shelf on a disposable side without
waiting 14 days, treat this strictly as time-shift setup and note it beside the evidence:

1. Read the side container's temporary Convex admin key without sourcing `/run/lar/media.env` (the
   key contains `|`):
   ```sh
   docker exec media-verify-<run>-<side>-lar-1 sh -c "sed -n 's/^CONVEX_SELF_HOSTED_ADMIN_KEY=//p' /run/lar/media.env"
   ```
2. Write `Authorization: Convex <key>` into a `0600` temporary header file and POST to
   `http://localhost:<port>/convex/api/mutation` with
   `{"path":"_system/frontend/patchDocumentsFields","args":{"table":"albums","ids":["<albumId>"],"fields":{"addedAt":1700000000000}},"format":"json"}`.
3. Delete the temporary header file immediately. Never capture or print the admin key.
