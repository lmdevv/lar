# @lar-media/contracts

Effect Schema contracts shared by the media service, the SDK, the CLI, and the clients. The core's
Convex functions stay plain TypeScript with `v` validators, declared in `packages/commands`
(ADR 0009). They import a few modules from here: `ticket`, `sign-in`, `library-folder`,
`direct-play`, `artwork`, `photos`, and `photo-seal`.

| Entry point                             | What it holds                                                                                         |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `@lar-media/contracts/ids`              | Branded Convex document IDs                                                                           |
| `@lar-media/contracts/units`            | `Milliseconds`, `EpochMillis`, `Bytes`                                                                |
| `@lar-media/contracts/scopes`           | The access levels a media command names, and the roles and scopes behind them                         |
| `@lar-media/contracts/command-access`   | The core's scope rule, which its guards and the agent tools both apply (ADR 0030)                     |
| `@lar-media/contracts/errors`           | Failure codes, the wire `CommandFailure`, and one tagged error per code                               |
| `@lar-media/contracts/content-rating`   | Certification to minimum age, and the rating rule                                                     |
| `@lar-media/contracts/clock`            | Shared clock math, drift classification, and clock offset estimation                                  |
| `@lar-media/contracts/ticket`           | The ticket format: signing, verifying, purposes, resources, and `artworkTicketId` (ADR 0011)          |
| `@lar-media/contracts/server-functions` | The core's functions only the media service calls, behind the `media-service` scope (ADR 0010)        |
| `@lar-media/contracts/ticket-vectors`   | Test keys and tickets that pin the ticket format's bytes                                              |
| `@lar-media/contracts/rate-limit`       | How often one client address may call what needs no session (ADR 0007)                                |
| `@lar-media/contracts/photos`           | Which files are photos, and where the server keeps each photo's files (ADR 0032)                      |
| `@lar-media/contracts/photo-seal`       | A photo's address, and the seal in it that opens one rendition of one photo (ADR 0032)                |
| `@lar-media/contracts/sign-in`          | The sign-in boundary's path and the pass the core checks (ADR 0007)                                   |
| `@lar-media/contracts/command`          | Media command types: `MediaCommand`, `AnyCommand`, `CommandGroup`, `FunctionPath`, `WireSchema`       |
| `@lar-media/contracts/media-commands`   | The media service's own HTTP commands (`mediaCommands`), with their routes and schemas                |
| `@lar-media/contracts/media-api`        | The media service's Effect HttpApi (playback negotiation, stream control, downloads, health)          |
| `@lar-media/contracts/media-playback`   | Its routes, request and response schemas, and tagged errors, for clients without Effect HTTP          |
| `@lar-media/contracts/artwork`          | Artwork keys, `ARTWORK_WIDTHS`, music's `COVER_SIZES`, and artwork URLs                               |
| `@lar-media/contracts/trickplay`        | Scrub thumbnail manifests and their URLs                                                              |
| `@lar-media/contracts/cast`             | What a Chromecast plays, and the receiver credential its URLs carry in place of the ticket (ADR 0011) |
| `@lar-media/contracts/direct-play`      | Whether a client plays a file directly, shared by the media service, the SDK, and the clients         |
| `@lar-media/contracts/library-folder`   | The one way a library folder is written down                                                          |
| `@lar-media/contracts/scan-failure`     | The prefixes of a scan's folder failures, which the apps read back                                    |
| `@lar-media/contracts/migration-plan`   | Jellyfin and Plex import plans, as the importer and its screens read them                             |
| `@lar-media/contracts/diagnostics`      | Retained log records, log queries, player diagnostic events, and client error reports                 |
| `@lar-media/contracts/request-id`       | The media service's request id and the header that carries it                                         |
| `@lar-media/contracts/models/*`         | DTOs: `account`, `catalog`, `common`, `jobs`, `migration`, `migration-service`, `playback`, `scan`    |

`media-api` is the only module that uses an unstable Effect module (`effect/http-api`); import
`media-playback` where that is not allowed.
