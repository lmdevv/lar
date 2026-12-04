# @lar/contracts

Effect Schema contracts shared by the media service, the SDK, the CLI, and the clients. The core's
Convex functions stay plain TypeScript with `v` validators, declared in `packages/commands`
(ADR 0009). They import a few modules from here: `ticket`, `sign-in`, `library-folder`,
`direct-play`, and `artwork`.

| Entry point                       | What it holds                                                                                         |
| --------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `@lar/contracts/ids`              | Branded Convex document IDs                                                                           |
| `@lar/contracts/units`            | `Milliseconds`, `EpochMillis`, `Bytes`                                                                |
| `@lar/contracts/scopes`           | The access levels a media command names, and the roles and scopes behind them                         |
| `@lar/contracts/errors`           | Failure codes, the wire `CommandFailure`, and one tagged error per code                               |
| `@lar/contracts/content-rating`   | Certification to minimum age, and the rating rule                                                     |
| `@lar/contracts/clock`            | Shared clock math, drift classification, and clock offset estimation                                  |
| `@lar/contracts/ticket`           | The ticket format: signing, verifying, purposes, resources, and `artworkTicketId` (ADR 0011)          |
| `@lar/contracts/server-functions` | The core's functions only the media service calls, behind the `media-service` scope (ADR 0010)        |
| `@lar/contracts/ticket-vectors`   | Test keys and tickets that pin the ticket format's bytes                                              |
| `@lar/contracts/rate-limit`       | How often one client address may call what needs no session (ADR 0007)                                |
| `@lar/contracts/sign-in`          | The sign-in boundary's path and the pass the core checks (ADR 0007)                                   |
| `@lar/contracts/command`          | Media command types: `MediaCommand`, `AnyCommand`, `CommandGroup`, `FunctionPath`, `WireSchema`       |
| `@lar/contracts/media-commands`   | The media service's own HTTP commands (`mediaCommands`), with their routes and schemas                |
| `@lar/contracts/media-api`        | The media service's Effect HttpApi (playback negotiation, stream control, downloads, health)          |
| `@lar/contracts/media-playback`   | Its routes, request and response schemas, and tagged errors, for clients without Effect HTTP          |
| `@lar/contracts/artwork`          | Artwork keys, `ARTWORK_WIDTHS`, music's `COVER_SIZES`, and artwork URLs                               |
| `@lar/contracts/trickplay`        | Scrub thumbnail manifests and their URLs                                                              |
| `@lar/contracts/cast`             | What a Chromecast plays, and the receiver credential its URLs carry in place of the ticket (ADR 0011) |
| `@lar/contracts/direct-play`      | Whether a client plays a file directly, shared by the media service, the SDK, and the clients         |
| `@lar/contracts/library-folder`   | The one way a library folder is written down                                                          |
| `@lar/contracts/scan-failure`     | The prefixes of a scan's folder failures, which the apps read back                                    |
| `@lar/contracts/migration-plan`   | Jellyfin and Plex import plans, as the importer and its screens read them                             |
| `@lar/contracts/diagnostics`      | Retained log records, log queries, player diagnostic events, and client error reports                 |
| `@lar/contracts/request-id`       | The media service's request id and the header that carries it                                         |
| `@lar/contracts/models/*`         | DTOs: `account`, `catalog`, `common`, `jobs`, `migration`, `migration-service`, `playback`, `scan`    |

`media-api` is the only module that uses an unstable Effect module (`effect/http-api`); import
`media-playback` where that is not allowed.
