/**
 * `@lar-media/sdk/effect`: the Effect core. `Platform.layer` connects to the platform deployment and
 * gives every platform command a method (`platform.core.server.info()`), and `MediaRoutes` calls
 * the media server's own routes with its session's token. `Playback` (with `PlayerDiagnostics`,
 * and `StallWatchdog`, which says when a player starts a stream that stood still again) and
 * `Downloads` stream and download through the media server, and `Versions` (with
 * `MediaLabels` naming their facts) describes a title's files. `SubtitleLanguages` provides the
 * curated subtitle language catalog, filtering, personalized pills, resolution, and error
 * formatting. `TranscodeLabels`
 * names where a stream's stages run and sums up the server's transcoding report.
 */
export * as Auth from "./auth";

export * as ConvexTransport from "./convex-transport";

export * as Downloads from "./downloads";

export * as MediaLabels from "./media-labels";

export * as MediaRoutes from "./media-routes";

export * as Platform from "./platform/platform";

export { createPlatformWithStorage } from "./platform/promise";

export * as Playback from "./playback";

export * as PlayerDiagnostics from "./player-diagnostics";

export * as ProgressReport from "./progress-report";

export * as StallWatchdog from "./stall-watchdog";

export * as SubtitleLanguages from "./subtitle-languages";

export type { PlayerEvent, PlayerPort } from "./room-sync/player-port";

export { MediaOrigin } from "./media-http";

export type { PlaybackCallError } from "./media-http";

export type { CallError } from "./sdk-errors";

export { ProtocolError, TransportError, answeredRequestOf } from "./sdk-errors";

export { DeviceSignInRefused } from "./platform/client";

export * as TokenStorage from "./token-storage";

export * as TranscodeLabels from "./transcode-labels";

export * as Versions from "./versions";
