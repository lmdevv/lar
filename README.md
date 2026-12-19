# Guest playback on phones and tablets

[PR #495](https://github.com/lmdevv/lar/pull/495) · [Player source at 7636686](https://github.com/lmdevv/lar/tree/7636686dda13b36c9d66081aed0f527d61aadca3/apps/web/movies) · [Guest tests](https://github.com/lmdevv/lar/blob/7636686dda13b36c9d66081aed0f527d61aadca3/apps/web/movies/e2e/playback/guest.spec.ts#L454)

These recordings show the browser running the guest player against an isolated Lar stack. The moving bars are generated H.264 test footage. The clips start after guest sign-in and omit audio. The two GIFs are lower-resolution previews of the phone recordings.

| Recording | What to check |
| --- | --- |
| [AirPlay](airplay.mp4) · 392 × 710 | Open the TV menu. The local video status and Safari fallback appear. Simulated WebKit events switch the player to the remote. Pause, skip ten seconds, resume and change back to the phone. |
| [Chromecast](chromecast.mp4) · 392 × 710 | Open track settings, then select Chromecast. Pause, skip, change volume, resume and stop casting. The local address warning is expected on this test server. |
| [Tablet](tablet.mp4) · 1024 × 768 | Pause, open the track sheet, select English subtitles, close the sheet, resume and skip ten seconds. |

## What the tests verified

The Chromium recordings use touch input. The [scripted Cast receiver](https://github.com/lmdevv/lar/blob/7636686dda13b36c9d66081aed0f527d61aadca3/apps/web/movies/e2e/playback/cast-fake.ts) fetched a byte range from the media server (HTTP 206). The test checked pause, seek, volume and resume commands before returning playback to the phone. “Living Room TV” is the test receiver name. The AirPlay test simulated the browser's wireless state and checked the video paused when the remote was used. Neither recording verifies playback on a physical television.

The landscape screenshot uses an 852 × 329 viewport. The three files named `safari-*` come from an earlier run on the iPhone 17 simulator with iOS 27 Display Zoom set to Larger Text. They show layout and native full-screen playback at 320 points wide and predate both the AirPlay changes and the removal of local brightness and volume sliders.

## Repeat the behavior checks

From the linked app revision, use an isolated development stack as described in [development.md](https://github.com/lmdevv/lar/blob/7636686dda13b36c9d66081aed0f527d61aadca3/docs/development.md). With the stack running and a Chromium build that decodes H.264 and AAC, run the guest suite.

```sh
E2E_CHROMIUM="$(command -v chromium)" pnpm --filter @lar-media/web-movies exec playwright test --no-deps --workers=1 --project=guest -g 'guest TV controls'
```

The recordings use the same fixtures with pauses added for readability. To verify the downloaded media in this directory, run `sha256sum -c SHA256SUMS`.
