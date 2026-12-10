# Lar Movies verification map

This directory is the maintained source for verifying what a Lar Movies user sees and does, and
what anyone does in the account client at `/`, which movies and music share. Read this index
before you drive the app, then use the matching feature file as the recipe.

## Baseline preconditions

- A side is up through `$S up [--side S]`, and `$S doctor [--side S]` passes.
- The side holds the demo library ([docs/demo-library.md](../../../../docs/demo-library.md)):
  `Movies` and `Shows`, 9 titles in all, which `$S cli -- movies titles list` lists.
- The side holds the seeded people, each a core user with the password `password123`. Each sees
  exactly this:

  | Who                   | Sees                                                    | Watching                                                                           |
  | --------------------- | ------------------------------------------------------- | ---------------------------------------------------------------------------------- |
  | Lucía (`lucia`, owner) | all 9 titles                                           | nothing yet                                                                        |
  | The kid (`kids`)      | `Big Buck Bunny`, `Caminandes`, `Cosmos Laundromat: First Cycle` | nothing                                                                  |
  | Mateo (`mateo`, admin) | all 9 titles                                           | My List: `Cosmos Laundromat: First Cycle`                                          |
  | Aiko (`aiko`, member, shared `Movies`) | all 9 titles                           | Continue watching: `Pioneer One · S1:E3` and `Elephants Dream` at 5:29; My List: `Sintel`, `Tears of Steel`, `Caminandes` |
  | Sam (`sam`, member)   | `Caminandes` and `Pioneer One` only                     | nothing                                                                            |

## Driving conventions

- Start every recipe from the baseline state unless its preconditions say otherwise. Watching
  changes it: a title played past its start shows `Resume` and joins Continue watching for that
  person. Run a recipe that needs a clean slate first, or as another person.

## Feature entry contract

Copy an existing feature file's shape; `scripts/features.test.mjs` checks it, here and in music.
Keep implementation details out of the map. Name only user paths, stable handles, required state,
commands, and observable proof.

## Features

- [First-run setup](./first-run-setup.md) covers the owner account, the first library and its
  scan, and adding a second library from Admin.
- [Browse and search](./browse.md) covers Home, the Movies and Shows pages, a title's page, genre,
  collection, and person pages, the command menu, the search page, and CLI search.
- [Playback](./playback.md) covers direct play, HLS with the audio or the whole video transcoded,
  HDR10 tone mapped to SDR, resuming, the player's controls, and the iOS app.
- [People and access](./people-and-access.md) covers signing in once at `/` for `/movies`, the
  kid user, a library that a member wasn't shared, and a shared device's picker.
- [Account and admin](./account-and-admin.md) covers the account client: a person's name, devices,
  and API keys, connecting an agent, approving a device from its code, and an admin's users, kid
  limits, groups, libraries, jobs, devices, guests, server, and backups.
- [My List and Continue watching](./my-list.md) covers adding to My List and the Continue
  watching row with its resume point and next episode.
- [Casting](./casting.md) covers Chromecast from the player and from `/music`'s Play on, a
  scripted Chromecast for both, signing out mid-cast, and AirPlay on iOS.
- [Downloads](./downloads.md) covers keeping a title in the movies iOS app and playing it with the
  server out of reach, the music iOS app's download settings, and the CLI's downloads and device
  cap.
- [Guest links](./guest-links.md) covers turning guest links on, letting a member make them,
  making, listing, and revoking one, and what a guest sees today.
- [Fix match](./fix-match.md) covers a library's files in the movies app, editing a title by hand,
  and refreshing its details.
- [Diagnostics](./diagnostics.md) covers the player's Stream info and the CLI's `logs` and
  `diagnostics` commands.
- [Hardware transcoding](./hardware-transcoding.md) covers converting video on the CPU, Quick
  Sync, and VA-API: which of decode, deinterlace, scale, HDR to SDR, keeping HDR, subtitle burn-in,
  and H.264, HEVC, and AV1 encode works on which path, measured as a grid.
- [Group sessions](./group-sessions.md) covers starting, joining, and leaving a session, approval
  and locked sessions, the guests' control switch, the shared next-episode countdown, the host
  going away, Up next, and joining from the iOS app.

Music runs on every side too, at `/music` on the same image. Its map is
[music/README.md](./music/README.md), with the music library, browsing, playback, search,
playlists, Connect, and Jams.
