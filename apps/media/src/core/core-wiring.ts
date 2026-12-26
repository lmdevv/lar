import { Effect, Layer, Option, type Redacted } from "effect";

import * as ArtworkKeys from "../artwork/artwork-keys.ts";
import * as BackupRoutes from "../backups/backup-routes.ts";
import * as Backups from "../backups/backups.ts";
import * as ConvexCli from "../backups/convex-cli.ts";
import * as CachePruner from "../cache-pruner.ts";
import * as AppEvents from "../diagnostics/app-events.ts";
import * as ClientErrors from "../diagnostics/client-errors.ts";
import * as DeviceEvents from "../diagnostics/device-events.ts";
import * as DiagnosticsRoutes from "../diagnostics/diagnostics-routes.ts";
import { doorOf } from "../http/doors.ts";
import * as HttpServer from "../http/http-server.ts";
import * as MetadataRoutes from "../http/metadata-routes.ts";
import { signInBudgetLayer } from "../http/rate-limit.ts";
import * as SignInBoundary from "../http/sign-in-boundary.ts";
import * as SignInPasses from "../http/sign-in-passes.ts";
import * as FolderRoutes from "../library/folder-routes.ts";
import * as LibrarySink from "../library/library-sink.ts";
import * as LogsRoutes from "../logging/logs-routes.ts";
import * as InternetAgents from "../mcp/internet-agents.ts";
import * as McpRoute from "../mcp/mcp-route.ts";
import * as OAuthRoutes from "../mcp/oauth-routes.ts";
import * as OAuthStore from "../mcp/oauth-store.ts";
import * as MediaTools from "../media/media-tools.ts";
import * as MediaConfig from "../media-config.ts";
import { servicesLayerWith } from "../media-service.ts";
import * as ArtistArtworkJob from "../music/artist-artwork/artist-artwork-job.ts";
import * as ArtistArtworkRoutes from "../music/artist-artwork/artist-artwork-routes.ts";
import * as ArtistArtworkClient from "../music/artist-artwork/provider-client.ts";
import * as LrclibClient from "../music/lyrics/lrclib-client.ts";
import * as LyricsJob from "../music/lyrics/lyrics-job.ts";
import * as RadioDirectory from "../music/radio-directory/provider.ts";
import * as RadioDirectoryRoutes from "../music/radio-directory/routes.ts";
import * as MusicArt from "../music/music-art.ts";
import * as MusicRoutes from "../music/music-routes.ts";
import * as MusicScanJob from "../music/music-scan-job.ts";
import * as RadioRoutes from "../music/radio/routes.ts";
import type * as RadioSource from "../music/radio/source.ts";
import * as RadioUpstream from "../music/radio/upstream.ts";
import * as TrackSources from "../music/track-sources.ts";
import * as MusicTranscoder from "../music/transcoder.ts";
import * as CoreImportJob from "../migration/core-import-job.ts";
import * as CoreImports from "../migration/core-imports.ts";
import * as ImportRoutes from "../migration/import-routes.ts";
import * as ImageRoutes from "../photos/image-routes.ts";
import * as PhotoFiles from "../photos/photo-files.ts";
import * as PhotoIngestJob from "../photos/photo-ingest-job.ts";
import * as PhotoMount from "../photos/photo-mount.ts";
import * as PhotoScanJob from "../photos/photo-scan-job.ts";
import * as PhotoStore from "../photos/photo-store.ts";
import * as PhotoSweepJob from "../photos/photo-sweep-job.ts";
import * as PhotoUploadRoutes from "../photos/photo-upload-routes.ts";
import * as PhotoUploads from "../photos/photo-uploads.ts";
import * as PhotoVideoJob from "../photos/photo-video-job.ts";
import * as PhotoVisibility from "../photos/photo-visibility.ts";
import * as EndedSessions from "../playback/ended-sessions.ts";
import * as PlaybackReporter from "../playback/playback-reporter.ts";
import * as StreamOwners from "../playback/stream-owners.ts";
import * as SubtitleRoutes from "../subtitles/subtitle-routes.ts";
import { RELEASE } from "../release.ts";
import * as CoreBackups from "./core-backups.ts";
import * as CoreCallLog from "./core-call-log.ts";
import * as CoreCallers from "./core-callers.ts";
import * as CoreFiles from "./core-files.ts";
import * as CoreJobs from "./core-jobs.ts";
import * as CoreMetadata from "./core-metadata.ts";
import * as CoreRescans from "./core-rescans.ts";
import * as CoreScan from "./core-scan.ts";
import * as CoreSegments from "./core-segments.ts";
import * as CoreSession from "./core-session.ts";
import * as CoreStatus from "./core-status.ts";
import * as CoreTickets from "./core-tickets.ts";
import * as CoreTrickplay from "./core-trickplay.ts";
import * as CoreUpdates from "./core-updates.ts";

/**
 * Where the core is (`CONVEX_URL`), the key it issued this server (`LAR_SERVICE_API_KEY`), and
 * the ring its tickets are signed with (`LAR_TICKET_KEYS`). Backups and restores run the core's
 * Convex CLI with `CONVEX_SELF_HOSTED_ADMIN_KEY` from `CONVEX_BACKEND_DIR`; without them they fail
 * as unavailable, naming the missing settings.
 */
export interface Options {
  readonly coreUrl: string;
  readonly serviceKey: Redacted.Redacted;
  readonly ticketKeys: Redacted.Redacted;
}

/**
 * The server's own routes, each checking its caller against the core, the sign-in boundary at
 * `coreUrl`, which every client signs in through, and only guests at the guest door (ADR 0007),
 * and `/mcp`, every command an API key may run as MCP tools (ADR 0030).
 */
const commandRoutes = (coreUrl: string, config: MediaConfig.Interface) =>
  Layer.mergeAll(
    SignInBoundary.layer({
      coreUrl,
      atGuestDoor: (host) => doorOf(host, config).kind === "guest",
    }),
    SubtitleRoutes.layer,
    MetadataRoutes.layer,
    ImportRoutes.layer,
    RadioDirectoryRoutes.layer(coreUrl),
    BackupRoutes.layer,
    FolderRoutes.layer,
    LogsRoutes.layer,
    DiagnosticsRoutes.layer,
    ClientErrors.layer,
    AppEvents.layer,
    DeviceEvents.layer,
    MusicRoutes.layer,
    ArtistArtworkRoutes.layer,
    RadioRoutes.layer,
    ImageRoutes.layer,
    PhotoUploadRoutes.layer,
    McpRoute.layer({ coreUrl }),
    OAuthRoutes.layer,
  );

const jobs = (sealKey: Redacted.Redacted) =>
  Effect.gen(function* () {
    const config = yield* MediaConfig.Service;

    const always = yield* Effect.all([
      CoreScan.handler,
      CoreSegments.handler,
      CoreMetadata.handler,
      CoreMetadata.personHandler,
      CoreBackups.handler,
      MusicScanJob.handler,
      LyricsJob.handler,
      ArtistArtworkJob.handler,
      PhotoScanJob.handler,
      PhotoIngestJob.handler,
      PhotoVideoJob.handler,
      PhotoSweepJob.handler,
    ]);

    const imports = yield* CoreImportJob.handlers(sealKey);

    const caps: CoreJobs.PoolCaps = {
      movies: 2,
      "movies.background": config.trickplay.concurrency,
      "movies.import": 1,
      // One music scan at a time (ADR 0014).
      music: 1,
      // One LRCLIB lookup at a time (ADR 0014).
      "music.background": 1,
      // One artist's artwork lookup at a time (ADR 0014).
      "music.artwork": 1,
      // The core allows two jobs that read photos at once; a scan or a sweep runs beside them.
      photos: 3,
      // One video at a time (ADR 0032).
      "photos.background": 1,
      server: 1,
    };

    return { handlers: [...always, ...imports, ...(yield* CoreTrickplay.handlers)], caps };
  });

/**
 * Scans write only through a scan job's own sink, under its lease, so the scanner the shared
 * services build is never asked to write: it refuses, rather than write without a lease.
 */
const noSharedSink: Layer.Layer<LibrarySink.Service> = Layer.succeed(
  LibrarySink.Service,
  LibrarySink.Service.of({
    previousIndex: () =>
      Effect.fail(new LibrarySink.LibrarySinkFailed({ operation: "previousIndex", cause: null })),
    upsertBatch: () =>
      Effect.fail(new LibrarySink.LibrarySinkFailed({ operation: "upsertBatch", cause: null })),
    reprobed: () =>
      Effect.fail(new LibrarySink.LibrarySinkFailed({ operation: "reprobed", cause: null })),
    markMissing: () =>
      Effect.fail(new LibrarySink.LibrarySinkFailed({ operation: "markMissing", cause: null })),
    reportProgress: () => Effect.void,
  }),
);

/**
 * The server on the core: signed in as its service principal, running the core's jobs, serving
 * bytes to core tickets, serving its own routes to people signed in to the core, asking the core
 * to rescan what changes on disk, reporting its status, checking daily for a newer Lar release,
 * keeping the core's failed, refused, and slow calls in the retained log (`CoreCallLog`), and
 * running the Jellyfin and Plex importer's flow (`CoreImports`). The retained log (`RetainedLogs`) comes from outside, as the
 * process's logging builds it. The core keeps no playback sessions (ADR 0011), so the server only
 * logs a playback's mode reports (`PlaybackReporter.layerLog`).
 */
export const layer = (
  options: Options,
  radio?: Layer.Layer<RadioSource.Service | RadioDirectory.Service>,
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const config = yield* MediaConfig.Service;

      const grants = CoreTickets.layer({
        ticketKeys: options.ticketKeys,
        idle: config.streamIdleTimeout,
      });

      return Layer.mergeAll(
        HttpServer.layer(commandRoutes(options.coreUrl, config), McpRoute.shutDoor),
        CoreJobs.layer(jobs(options.serviceKey)),
        CoreTrickplay.sweepLayer,
        CoreStatus.layer,
        CoreUpdates.layer({
          release: RELEASE,
          install: config.install,
          allowed: config.updateCheck,
          url: CoreUpdates.LATEST_RELEASE_URL,
        }),
        CoreRescans.layer,
        CoreCallLog.layer,
        Backups.layerSyncOnStart,
      ).pipe(
        Layer.provideMerge(CoreImports.layer(options.serviceKey)),
        Layer.provideMerge(
          Layer.mergeAll(
            MusicArt.layer,
            radio ??
              Layer.merge(
                RadioDirectory.layer,
                RadioUpstream.layer([config.mediaBaseUrl, ...Option.toArray(config.guestUrl)]),
              ),
            TrackSources.layer,
            MusicTranscoder.layer,
            LrclibClient.layer,
            ArtistArtworkClient.layer,
            PhotoFiles.layer,
            PhotoUploads.layer.pipe(
              Layer.provideMerge(PhotoMount.layer),
              Layer.provideMerge(PhotoStore.layer),
            ),
            PhotoVisibility.layer,
          ),
        ),
        Layer.provideMerge(CachePruner.layer),
        Layer.provideMerge(
          Backups.layer.pipe(Layer.provide([ConvexCli.layer, CoreBackups.catalogLayer])),
        ),
        Layer.provide(CoreCallers.layer(options.coreUrl)),
        Layer.provideMerge(servicesLayerWith(MediaTools.layer)),
        Layer.provideMerge(ArtworkKeys.layerKeyed(options.serviceKey)),
        Layer.provideMerge(grants),
        Layer.provideMerge(StreamOwners.layer),
        Layer.provide(
          Layer.mergeAll(
            CoreFiles.layer,
            PlaybackReporter.layerLog,
            CoreStatus.healthLayer,
            EndedSessions.layerNone,
            noSharedSink,
          ),
        ),
        Layer.provide(InternetAgents.layer),
        Layer.provide(OAuthStore.coreLayer),
        Layer.provideMerge(
          CoreSession.layer({ convexUrl: options.coreUrl, apiKey: options.serviceKey }),
        ),
        Layer.provideMerge(
          Layer.mergeAll(SignInPasses.layer(options.ticketKeys), signInBudgetLayer),
        ),
      );
    }),
  );
