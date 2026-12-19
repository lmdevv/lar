# Radio on Web and iOS

Tested [3080ad45c](https://github.com/lmdevv/lar/commit/3080ad45cba166a99d4fa26bfd28dbbaa3a79e56) on December 19, 2026. [PR #496](https://github.com/lmdevv/lar/pull/496) · [Selected logs and checksums](checks.log) · [CI](https://github.com/lmdevv/lar/commit/3080ad45cba166a99d4fa26bfd28dbbaa3a79e56/checks) · [ADS-343](https://linear.app/adsfsd/issue/ADS-343/add-internet-radio-stations)

## Recordings

Both silent captures are attached directly to the PR. The isolated demo accounts use generated tones, original covers, a local directory fixture and an MP3 source with ICY metadata. Lar’s sign-in, Convex library, signed stream and title feed run normally. The recordings use the application code in the tested commit. Two blank lines were added to the browser test to pass lint.

* [Web · 40 seconds](https://github.com/user-attachments/assets/cc87c13b-f03f-43cc-a4cc-6caa4101c21c). Signal Study plays while the listener browses favorites, switches to covers, opens Search and chooses Ambient. The listener previews Aurora FM, sees Night Lights, saves and favorites it, pauses, resumes and switches to Sunroom. Return to queue restores Signal Study at 0:24 with the Play button visible. T3 recorded the browser tab.
* [iPhone 17 simulator · 80 seconds](https://github.com/user-attachments/assets/d1be89b7-7723-4143-b1d8-987cd9981db0). The listener opens the song menu and sleep timer, browses favorites, finds Aurora FM in Search, previews, saves, favorites, pauses and resumes. The live player shows the fallback and Sunroom's custom artwork. Lock and unlock appear around 1:04. The queue row predicts 1:07. The song returns paused at 1:07. T3 recorded the app. Seven idle intervals were cut and the capture was scaled to 804 × 1748. The clock advances across cuts.

Each demo account retained two songs and one private, favorited Aurora FM station. The phone account had one play of Signal Study. The Web account had no history. Neither recorded a station as a song.

**Hardware limits.** The simulator showed the clock without system media controls and the live player after unlock. No physical phone was listed by the device host. Continuous audible background playback, system transport, headphone input and routing to an AirPlay receiver still require hardware verification.

## Checks

Counts are passed / failed / skipped. The rows are separate runs. The full commit hook overlaps the targeted checks.

| Run | Expected and observed | Counts |
| --- | --- | --- |
| Clients and player | Paused position, live title and artwork, pause on unplug, headset commands, timer completion and failure recovery passed | 1305 / 0 / 0 |
| Radio and directory | Stream safety, ICY, playlist handling and live directory lookup passed | 61 / 0 / 0 |
| Stack and grants | A household revoke closed a live stream. Restrictions, guest denial, preview isolation and history checks passed | 7 / 0 / 0 |
| Chromium | Playback advanced on a ticketed stream. The queue matched after return within 1.5 seconds of the prior position. Keyboard, artwork, edits, playlist URL, retry, revocation, restrictions, delayed requests and production loopback rejection passed | 8 / 0 / 0 |
| [Phone adapter probe](client-smoke.test.tsx) | The real SDK and signed proxy delivered MP3 bytes and Night Lights. A test audio sink captured the lock-screen title. Saving, favoriting, returning at 185,000 ms, PLS playback and removal passed | 1 / 0 / 0 |

TypeScript, lint, formatting, Knip, Web production build, Expo iOS export and simulator Release build passed. The final hook reported 5,961 passes, 0 failures and 893 skips. Skipped checks are excluded from the pass count.

The initial full hook reported 12 media test failures under high load and lint problems in the browser test and the docs collection. After the docs sync completed and spacing was fixed, the hook ran again with six Vitest workers and five Go processors. One browser run timed out on Retry during edits. A fresh run passed all eight scenarios, including a stronger check that revocation removes the station row regardless of the action label. The command log includes the final runs.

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

The commit hook ran automatically with `VITEST_MAX_WORKERS=6 GOMAXPROCS=5 git commit` on the staged changes. To repeat it, stage the diff in a disposable checkout and run `VITEST_MAX_WORKERS=6 GOMAXPROCS=5 pnpm exec lefthook run pre-commit`.

For the device run, start the radio fixture with a generated two-song library and a private station with a cover. Start a song and open Library → Radio → Find stations → Ambient. Preview Aurora FM, open the mini player, save and favorite the station. Pause, resume and switch to a saved station with artwork. Lock and unlock. Check that Return to queue shows the title and the position that appears when the paused song opens.

## Review checks

The controller invalidates a pending preview when a listener selects another song. Browser and controller tests hold the preview request across that selection. The player and Search guard against a second save until the library reflects the first one. Buffering controls announce Pause. A failed preview save no longer leaves a warning on the next station. The simulator check also caught the Search header hiding the filters on arrival, which the rebuilt screen corrects.
