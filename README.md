# Internet Radio in Lar Music

Tested [a62d11c5f](https://github.com/lmdevv/lar/commit/a62d11c5f8151b108c10e8b131da25046bf83ff0) against main at 0bb0aee8d, December 19, 2026. [Selected command output and video checksums](checks.log) · [CI for this commit](https://github.com/lmdevv/lar/commit/a62d11c5f8151b108c10e8b131da25046bf83ff0/checks) · [ADS-343](https://linear.app/adsfsd/issue/ADS-343/add-internet-radio-stations)

## Recordings

Open each MP4 and choose **Download raw file** if GitHub shows a file summary. Both are silent screen captures. The app plays generated tones. No broadcast audio, personal library or credentials are included.

* [Web, 32 seconds](web-radio.mp4). T3 browser preview shows Signal Study playing, directory search, Aurora FM preview, the Night Lights title, save, favorite, pause, resume and return to the paused song. Recorded during development before the last changes for delayed actions and refreshed station details. The final Playwright run checks the same playback path and the added races.
* [iOS, 85 seconds](ios-radio.mp4). The iPhone 17 simulator runs the Release app. The song plays at the start. Search and preview begin around 0:12, save and favorite around 0:25, and the live player opens around 0:38. Lock and unlock occur around 0:45. The live player reappears, then the listener pauses, reconnects and returns to Signal Study paused at 0:26. T3 recorded the device. Two idle intervals were cut and the clip was scaled to 804 × 1748. The clock advances across cuts.

The recordings use separate demo accounts on the worktree's Convex deployment, sign-in service and Lar media server. The fixture entry point supplies a deterministic directory and MP3 stream with ICY metadata. Real clients obtain signed tickets, stream from Lar and receive title events. After the recordings both accounts had Aurora FM saved privately and favorited, two queue entries and zero song history entries. The external directory check separately resolved the 10,000th search result and retrieved country facets.

**Hardware limits.** The simulator displayed its clock without system media controls. Lar showed Live on unlock. This leaves continuous audible playback while locked and system controls unverified. No physical iPhone was available through the device host. Hardware checks for lock-screen transport, headset and AirPlay output remain open. The native output and command tests cover the app side of these events.

## Checks

Counts are passed / failed / skipped. The rows below cover the final tree. Hook runs overlap these tests.

| Run | Expected and observed | Counts |
| --- | --- | --- |
| Clients and player | Paused position, live title and artwork, pause on unplug, headset commands, timer completion and failure recovery passed | 1292 / 0 / 0 |
| Radio and directory | Stream safety, ICY, playlist handling and live directory lookup passed | 61 / 0 / 0 |
| Stack and grants | A household revoke closed a live stream. Restrictions, guest denial, preview isolation and history checks passed | 7 / 0 / 0 |
| Chromium | Playback advanced on a ticketed stream. The queue matched after return within 1.5 seconds of the prior position. Keyboard, artwork, edits, playlist URL, retry, revocation, restrictions, delayed requests and production loopback rejection passed | 7 / 0 / 0 |
| [Phone adapter probe](client-smoke.test.tsx) | The real SDK and signed proxy delivered MP3 bytes and Night Lights. A test audio sink captured the lock-screen title. Saving, favoriting, returning at 185,000 ms, PLS playback and removal passed | 1 / 0 / 0 |

TypeScript, lint, formatting, Knip, Web production build, Expo iOS export and simulator Release build passed. The first commit hook covered 5,751 passes, 0 failures and 893 skips. The second covered 1,292 passes, 0 failures and 0 skips. The log keeps them separate. Logs omit credentials, machine paths, ticket URLs and unrelated build output.

## Reproduction

Linux x86_64, Node 24.22.3, pnpm 12.3.4, Chromium 158.0.8127.88 and FFmpeg. Use an initialized development checkout with its own stack. Run the browser and adapter tests sequentially because each starts a media service. Trace recording is off to keep session data out of artifacts.

```sh
pnpm install --frozen-lockfile
scripts/dev-stack.sh up
pnpm exec vitest run --project other apps/web/music apps/mobile/music packages/player
RADIO_BROWSER_SMOKE=1 pnpm exec vitest run apps/media/src/music/radio apps/media/src/music/radio-directory
LAR_STACK_TESTS=1 pnpm exec vitest run --no-file-parallelism apps/media/src/stack/radio-stack.test.ts packages/platform/test/music/radio.test.ts
E2E_CHROMIUM=$(command -v chromium) pnpm --filter @lar-media/web-music exec playwright test e2e/radio.spec.ts e2e/radio-access.spec.ts --trace off
pnpm --filter @lar-media/player --filter @lar-media/mobile-music --filter @lar-media/web-music typecheck
pnpm --filter @lar-media/contracts typecheck
pnpm exec oxlint --disable-nested-config apps/mobile/music apps/web/music packages/player
pnpm exec oxfmt --disable-nested-config --check
pnpm exec knip
pnpm --filter @lar-media/web-music build
pnpm --filter @lar-media/mobile-music bundle
```

The extra Vitest probe runs from the player's source directory. The following commands retrieve its source from the evidence branch and remove the temporary test on exit.

```sh
git fetch https://github.com/lmdevv/lar.git refs/heads/evidence/ads-343-radio-clients
(
  set -eC
  file=packages/player/src/client-smoke.test.tsx
  git show FETCH_HEAD:client-smoke.test.tsx > "$file"
  trap 'rm -f "$file"' EXIT
  pnpm exec vitest run "$file"
)
```

The simulator used macOS 27.0.1 arm64, Xcode 27.0 (27A266a) and iOS 27.0. In a separate Mac checkout, the generated target, entitlements and local Expo configuration used a .ads343 bundle suffix and omitted the signing team from Expo configuration to isolate the test account. The application source used the radio changes in this PR. No simulator identity change ships. The destination and derived data path below are parameters for the local simulator and build directory.

```sh
pnpm install --frozen-lockfile --ignore-scripts
cd apps/mobile/music
CI=1 npx expo prebuild -p ios
cd ios
xcodebuild -workspace music.xcworkspace -scheme music -configuration Release -sdk iphonesimulator -destination "id=$SIMULATOR_ID" -derivedDataPath "$DERIVED_DATA" build -quiet
```

For the device run, start the fixture with a generated two-song library, sign in to the isolated server, start a song and open Library → Radio. Search for Aurora, preview it, save and favorite it. Open the live player, lock and unlock, pause and resume, then choose Return to queue. Open Now Playing and check the position and Play button. The fixture uses a separate build entry. The production access scenario runs the normal server and expects HTTP 403 for a signed loopback station.

## Review results

The review found a pause lost on preview save, a race between a media error and a geographic restriction response, and an end-of-stream race at the sleep deadline. The fixes preserve pause, report the server error and treat timer completion as a pause. Follow-up probes found stale details after edits and actions completing after navigation or Pause. The session now tracks the active player and the browser suite holds preview and save requests to reproduce both races.
