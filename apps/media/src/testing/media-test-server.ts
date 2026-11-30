import { createServer } from "node:http";

import { NodeHttpServer, NodeServices } from "@effect/platform-node";
import {
  Context,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Logger,
  Option,
  Path,
  References,
} from "effect";
import { FetchHttpClient, HttpServer } from "effect/http";

import * as BackendHealth from "../backend-health.ts";
import { routesLayer, serve } from "../http/http-server.ts";
import type { LogRecord } from "@media/contracts/diagnostics";
import { type MediaFileId, LibraryId } from "@media/contracts/ids";
import * as LibraryScanner from "../library/library-scanner.ts";
import { decodeRecord } from "../logging/log-query.ts";
import * as MemoryLibrary from "../library/memory-library.ts";
import * as MediaConfig from "../media-config.ts";
import * as MediaTools from "../media/media-tools.ts";
import { servicesLayerWith } from "../media-service.ts";
import { redactedLine } from "../observability.ts";
import * as EndedSessions from "../playback/ended-sessions.ts";
import * as PlaybackReporter from "../playback/playback-reporter.ts";
import type { MeasuredRow } from "../playback/cpu-capacity.ts";
import * as CpuMeasurement from "../playback/cpu-measurement.ts";
import * as TranscodeCapabilities from "../playback/transcode-capabilities.ts";
import * as StreamOwners from "../playback/stream-owners.ts";
import * as SessionReports from "../playback/session-reports.ts";
import * as FixtureWorkspace from "./fixture-workspace.ts";
import * as TestSessions from "./test-sessions.ts";
import { testConfigLayer } from "./test-config.ts";
import { testArtworkKeysLayer, testTokensLayer } from "./test-tokens.ts";

/** Where the test server listens and how to find fixture files in its store. */
export interface Interface {
  /** Every log entry so far, oldest first, redacted as the service redacts its log. */
  readonly logged: () => ReadonlyArray<LogRecord>;
  /** Base URL of the running server, such as `http://127.0.0.1:41234`. */
  readonly baseUrl: string;
  readonly transcodeDir: string;
  readonly fileId: (library: "movies" | "shows", relativePath: string) => MediaFileId;
}

/** The running test server. */
export class Service extends Context.Service<Service, Interface>()(
  "@media/server/test/MediaTestServer",
) {}

const MOVIES = LibraryId.make("movies");

const SHOWS = LibraryId.make("shows");

interface Options {
  readonly fileSystem?: (real: FileSystem.FileSystem) => FileSystem.FileSystem;
  /**
   * Follows the sessions `TestSessions` scripts, with the real ended-session registry over its
   * reports. With no session reports and no session ever ended when absent; the scripted sessions
   * are then present but nothing follows them.
   */
  readonly reports?: true;
  /** Wraps the real ffmpeg and ffprobe the server's own services run, such as to hold an exit. */
  readonly mediaTools?: (real: MediaTools.Interface) => MediaTools.Interface;
  /** How long a negotiation waits for its probes; 60 seconds when absent. */
  readonly negotiationBudget?: Duration.Duration;
  /** How long a diagnosis re-probes a failed run's suspects; 30 seconds when absent. */
  readonly diagnosisBudget?: Duration.Duration;
  /** How long one capability probe or device check runs; the service's own when absent. */
  readonly probeTimeout?: Duration.Duration;
  /**
   * Measures what the CPU sustains, as a server does, of `rows` alone, reading the machine's CPU
   * time from `times` and trying a dropped measurement again `againAfter` later. Nothing is
   * measured when absent.
   */
  readonly cpuMeasurement?: {
    readonly rows: ReadonlyArray<MeasuredRow>;
    readonly times: () => CpuMeasurement.MachineTimes | undefined;
    readonly againAfter: Duration.Duration;
  };
}

/**
 * Builds the server with extra environment `overrides` (for example `STREAM_IDLE_SECONDS`).
 * The fixture workspace is approved as the only library root.
 */
export const layer = (overrides: Readonly<Record<string, string>> = {}, options: Options = {}) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const workspace = yield* FixtureWorkspace.Service;
      const path = yield* Path.Path;
      const transcodeDir = path.join(workspace.root, "transcode");

      const config = testConfigLayer({
        LIBRARY_ROOTS: workspace.root,
        DATA_DIR: path.join(workspace.root, "data"),
        TRANSCODE_DIR: transcodeDir,
        MEDIA_BASE_URL: "http://media.test",
        MIN_FREE_TRANSCODE_MB: "1",
        ...overrides,
      });

      const logged: Array<LogRecord> = [];

      const logging = Layer.mergeAll(
        Logger.layer(
          [
            Logger.map(redactedLine, (line) => {
              logged.push(...Option.toArray(decodeRecord(line)));
            }),
          ],
          { mergeWithExisting: true },
        ),
        Layer.effect(
          References.MinimumLogLevel,
          Effect.map(MediaConfig.Service, (settings) => settings.logs.level),
        ).pipe(Layer.provide(config)),
      );

      const reports =
        options.reports === true
          ? EndedSessions.layer.pipe(Layer.provideMerge(TestSessions.reportsLayer))
          : Layer.merge(SessionReports.layerNone, EndedSessions.layerNone);

      const fileSystem = Layer.effect(
        FileSystem.FileSystem,
        Effect.map(FileSystem.FileSystem, options.fileSystem ?? ((real) => real)),
      );

      const tools = Layer.effect(
        MediaTools.Service,
        Effect.map(MediaTools.Service, options.mediaTools ?? ((real) => real)),
      ).pipe(Layer.provide(MediaTools.layer));

      // Negotiations wait for every probe their chain needs, and diagnoses for every probe of
      // their suspects, so the stages a test's streams run on and recover to do not depend on how
      // busy the machine is.
      const budget = Layer.mergeAll(
        Layer.succeed(
          TranscodeCapabilities.NegotiationBudget,
          options.negotiationBudget ?? Duration.seconds(60),
        ),
        Layer.succeed(
          TranscodeCapabilities.DiagnosisBudget,
          options.diagnosisBudget ?? Duration.seconds(30),
        ),
      );

      const probeTimeout =
        options.probeTimeout === undefined
          ? Layer.empty
          : Layer.succeed(TranscodeCapabilities.ProbeTimeout, options.probeTimeout);

      const measurement =
        options.cpuMeasurement === undefined
          ? Layer.empty
          : Layer.mergeAll(
              Layer.succeed(TranscodeCapabilities.MeasuresCpu, true),
              Layer.succeed(
                TranscodeCapabilities.MeasureAgainAfter,
                options.cpuMeasurement.againAfter,
              ),
              Layer.succeed(CpuMeasurement.MeasuredRows, options.cpuMeasurement.rows),
              Layer.succeed(
                CpuMeasurement.MachineCpuTimes,
                Effect.sync(options.cpuMeasurement.times),
              ),
            );

      const services = servicesLayerWith(tools).pipe(
        Layer.provide(budget),
        Layer.provide(probeTimeout),
        Layer.provide(measurement),
        Layer.provideMerge(testTokensLayer),
        Layer.provideMerge(StreamOwners.layer),
        Layer.provideMerge(testArtworkKeysLayer),
        Layer.provideMerge(
          Layer.mergeAll(
            MemoryLibrary.layer,
            PlaybackReporter.layerRecording,
            BackendHealth.layerStandalone,
            reports,
          ),
        ),
        Layer.provideMerge(TestSessions.layer),
        Layer.provideMerge(config),
        Layer.provide(fileSystem),
      );

      const server = serve(routesLayer.pipe(Layer.provide(fileSystem))).pipe(
        Layer.provideMerge(NodeHttpServer.layer(createServer, { port: 0, host: "127.0.0.1" })),
      );

      const ready = Layer.effect(
        Service,
        Effect.gen(function* () {
          const scanner = yield* LibraryScanner.Service;

          for (const [libraryId, root] of [
            [MOVIES, workspace.library.moviesRoot],
            [SHOWS, workspace.library.showsRoot],
          ] as const) {
            yield* scanner.scan({ libraryId, root, mode: "incremental" }).pipe(Effect.orDie);
          }

          return yield* HttpServer.addressFormattedWith((baseUrl) =>
            Effect.succeed(
              Service.of({
                logged: () => logged,
                baseUrl,
                transcodeDir,
                fileId: (name, relativePath) =>
                  MemoryLibrary.fileIdOf(name === "movies" ? MOVIES : SHOWS, relativePath),
              }),
            ),
          );
        }),
      );

      return ready.pipe(
        Layer.provideMerge(server),
        Layer.provideMerge(services),
        Layer.provide(logging),
      );
    }),
  ).pipe(
    Layer.provideMerge(FixtureWorkspace.layer),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer)),
  );
