# Lar Photos for iPhone and iPad

The iOS app: Expo SDK 58, Expo Router, and Uniwind (Tailwind 4 for React Native) over the platform
SDK (`@lar-media/sdk/react`) and `@lar-media/mobile-core`. Its tokens are in `src/global.css`. The
theme follows the system until the person picks one in their account.

## What it does

A person connects to their server, signs in, and sees two tabs, Photos and Albums. The button
beside the title opens their account: name, server, devices, appearance, and sign out.

Photos is the timeline: their photos by month, newest first. A pinch changes how many are in a row,
and a drag along the edge goes to any month. Albums says how many they have.

A tap opens a photo on the whole screen: swipe to the next, pinch to zoom, play a video or a Live
Photo, read its details, save it to the phone, or share it. Pull it down to close it.

The + adds photos from the phone. They go on uploading while the app is closed, and a small sign in
the bar leads to what is left. Each arrives as the file the phone's library has, byte for byte. One
that was changed in Photos comes as the new file iOS makes of it, as the picker gives nothing else.

- `src/timeline` is the grid. `view.ts` decides what is drawn and where the person is, and has no
  React in it. The rules shared with the web are in `packages/photos-core`.
- `src/viewer` is the open photo. `strip.ts` decides which photos are side by side and which of them
  load, and `flight.ts` where a photo is on its way in and out. Neither has React in it.
- `src/outgoing` saves and shares. `sending.ts` is what happens in which order, and `phone.ts` the
  phone that does it.
- `src/library` is what the server gives: the lists, and the pictures with their pass and what the
  phone keeps of them.
- `modules/photo-sender` sends photos and keeps the session. `ios/engine` is all that decides, and
  knows nothing of iOS. `src/upload` only asks it and shows what it says.
- `modules/url-cache` keeps iOS from storing the pictures a second time, `modules/film-loader` loads
  videos piece by piece, `modules/photo-export` is the phone's library and share sheet, and
  `modules/key-presses` an iPad's keyboard. `package.json` has `expo-image` built from source, so its
  patch in `patches/` applies.

[ADR 0032](../../../docs/decisions/0032-photos-live-in-a-vault-or-a-library.md), "The iOS client",
has the details.

## What stays on the phone

- **Pictures,** the grid's and the large ones of photos that were open, up to 500 MB, for seven days
  after they were last shown. Signing out deletes them all. A photo that is no longer shared is not
  drawn, but its pictures lie there until then.
- **The newest page of the timeline,** for a start without waiting. A photo that went while the app
  was closed therefore shows at the start until the server answers, about a quarter of a second. Out
  of reach of the server it shows for eight seconds, until the app says so.
- **A copy of each picked photo until the server has it,** out of the phone's backup. Signing out,
  changing the server, and someone else signing in delete the copies. After a session that only ended
  they wait for the same person, while the pictures above are deleted.
- **No other photo's own file, and no video or clip.** The app loads them anew each time. The files it gets
  to save or share a photo are deleted once that is done, at a sign-out, and at each launch.
- **iOS's own pictures of the screen,** which it takes for the app switcher and keeps in the app's
  `Library/SplashBoard`. They show what was on the screen, be it the grid or one photo, and stay
  after signing out until iOS takes the next ones. iOS gives an app no call that deletes them.
- **Until the next launch or sign-out, part of a file** that was loading to be saved or shared when
  the app was closed. iOS keeps it in the app's `tmp`, as `CFNetworkDownload_…`.

## How it connects

The app asks for the server's address, or an invite link, and signs in through the server's sign-in
boundary. On a phone where another Lar app is signed in, it connects to that server and signs in
without asking, as its own device. Once it has had a session of its own, it asks for the password
instead (D59). Scan QR code reads an invite or reset link, a device's sign-in code, or a server's
address. Its links open with `larphotos://`, such as `larphotos://invite/<code>?server=<server>`.
A link to nothing the app has leaves it where it is.

`src/lib/session-phase.ts` decides which screens show: connecting, unreachable, signed out, a server
with no owner yet, a session without photos, or the tabs. A session has photos when its scopes
include `photos:read`, as in the web client.
[ADR 0020](../../../docs/decisions/0020-branded-clients-with-one-sign-in.md), "The photos iOS app as
built", has the details.

## Develop

Native code needs a development build; Expo Go does not carry the modules this app uses. On a Mac
with Xcode:

```sh
pnpm install
cd apps/mobile/photos
npx expo run:ios            # builds the dev client into a simulator and starts Metro
```

After the first build, only JavaScript changes reload: `pnpm --filter @lar-media/mobile-photos dev`
starts Metro, and the dev client opens it from
`exp+photos://expo-development-client/?url=<metro-url>`. From Linux,
`.agents/skills/verify-media/scripts/verify-media.sh ios up --app photos` builds the dev client on
the Mac over ssh, installs it, and forwards a stack's port and Metro to the simulator.

The tests of the film loader and the share sheet run on a Mac without a simulator, in `modules`:

```sh
swiftc film-loader/ios/engine/*.swift film-loader/tests/*.swift -o /tmp/test-film && /tmp/test-film
swiftc photo-export/ios/Ending.swift photo-export/tests/main.swift -o /tmp/test-share && /tmp/test-share
```

The sender's tests run on a Mac without a simulator, in `modules/photo-sender`:

```sh
swiftc ios/engine/*.swift tests/*.swift -o /tmp/test-sender && /tmp/test-sender
```

They also play random histories: picks, answers, kills, sign-outs, and moves to other addresses in any
order. One that fails prints its seed, and `SEEDS=7 /tmp/test-sender histories` plays it again, or
`SEEDS=1-5000` many more.

`tests/live` is the same engine as a program, which sends a folder's files to a real server.

`ios/` is generated by `expo prebuild` and is not committed: configure native behavior in
`app.json`. `pnpm --filter @lar-media/mobile-photos bundle` exports the iOS bundle with Metro, as CI
does. Uniwind regenerates `src/uniwind-types.d.ts` whenever Metro runs; commit it, since
typechecking needs it.
