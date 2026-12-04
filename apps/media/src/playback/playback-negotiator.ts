import type { PlaybackSessionId } from "@lar-media/contracts/ids";
import {
  type ConnectionFit,
  type ConnectionReport,
  type FileResolverUnavailable,
  type MediaFileNotFound,
  type NegotiateRequest,
  type NegotiateResponse,
  type PlaybackQuality,
  type PlaybackSessionEnded,
  PlaybackTokenInvalid,
  UnsupportedPlayback,
} from "@lar-media/contracts/media-playback";
import { Clock, Context, Duration, Effect, FileSystem, Layer, Option, Path, Ref } from "effect";
import type { Redacted } from "effect";

import * as MediaConfig from "../media-config.ts";
import { TextSource, textStyle } from "../subtitles/burned-text.ts";
import { sidecarTrackId, subtitleTracks } from "../subtitles/subtitle-tracks.ts";
import * as FileResolver from "./file-resolver.ts";
import { resolveInsideRoots } from "./file-resolver.ts";
import { sourceScope } from "./capability-inventory.ts";
import {
  demandOf,
  Fetched,
  type Learned,
  learn,
  limitOf,
  NOTHING_LEARNED,
  qualityWithin,
  Report,
  tighter,
} from "./connection-fit.ts";
import { audioBitrate } from "./hls-variant.ts";
import * as KeyframeIndex from "./keyframe-index.ts";
import {
  AudioPlan,
  BurnRequest,
  decidePlayback,
  decideWithin,
  type DecisionOptions,
  ENCODE_REFUSALS,
  encodeIntent,
  hlsAudioPlan,
  modeOf,
  outputTargets,
  PlaybackPlan,
  selectAudio,
  VideoPlan,
} from "./playback-decision.ts";
import * as PlaybackReporter from "./playback-reporter.ts";
import * as PlaybackToken from "./playback-grants.ts";
import * as StreamSessions from "./stream-sessions.ts";
import * as TranscodeCapabilities from "./transcode-capabilities.ts";
import { deliveredVideo } from "./transcode-diagnostics.ts";
import { type CapabilitySnapshot, sourceOf } from "./video-pipeline.ts";

type NegotiateError =
  | PlaybackTokenInvalid
  | PlaybackSessionEnded
  | MediaFileNotFound
  | FileResolverUnavailable
  | UnsupportedPlayback
  | StreamSessions.StartError;

/** Negotiates playback. */
export interface Interface {
  readonly negotiate: (
    request: NegotiateRequest,
  ) => Effect.Effect<NegotiateResponse, NegotiateError>;
}

/** The playback negotiator. */
export class Service extends Context.Service<Service, Interface>()(
  "@lar-media/server/PlaybackNegotiator",
) {}

const KEYFRAME_WAIT = Duration.seconds(2);

/**
 * How long the negotiator keeps what a playback session learned of its connection after the
 * session's last negotiation on Auto.
 */
const LEARNED_FOR = Duration.hours(24);

/** What a playback session learned of its connection, and when it last negotiated on Auto. */
interface Remembered {
  readonly learned: Learned;
  readonly at: number;
}

/** What an Auto negotiation asks the decision for, and what its answer says of the fit. */
interface Fitted {
  readonly quality: PlaybackQuality | undefined;
  readonly connection: ConnectionFit;
}

/**
 * A snapshot that verifies nothing: what Direct play and copies are decided from, as they need no
 * evidence, and what a file no encode can serve plans with.
 */
const NOTHING_VERIFIED: CapabilitySnapshot = {
  domains: [],
  verified: new Set(),
  excluded: new Set(),
};

/** Whether `plan` reached the encode rung: an encode, or none that this server could run. */
const reachesEncode = (plan: PlaybackPlan): boolean =>
  PlaybackPlan.$match(plan, {
    Direct: () => false,
    Hls: ({ video }) => VideoPlan.$is("Encode")(video),
    Unsupported: ({ reason }) => ENCODE_REFUSALS.has(reason),
  });

/** What drawing a subtitle track in asks of the decision, and of the stream for a text track. */
interface Burning {
  readonly request: BurnRequest;
  readonly text: StreamSessions.StartRequest["burnText"];
}

/**
 * The subtitle track `trackId` names, as a burn: an embedded image track by its stream index, an
 * embedded or sidecar text track libass draws, or refused when the file has no such track.
 */
const burningOf = (file: FileResolver.CheckedMediaFile, trackId: string): Burning => {
  const track = subtitleTracks(file).find((candidate) => candidate.id === trackId);
  const refused: Burning = { request: BurnRequest.Refused(), text: undefined };

  if (track === undefined) return refused;

  if (track.source === "embedded") {
    const stream = Number(track.id.slice(1));

    if (track.kind === "bitmap") return { request: BurnRequest.Image({ stream }), text: undefined };
    const style = textStyle(track.codec);

    return {
      request: BurnRequest.Text({ subtitle: { codec: track.codec, style } }),
      text: { text: TextSource.Embedded({ stream }), style },
    };
  }

  const sidecar = file.subtitles.find((candidate) => sidecarTrackId(candidate.path) === trackId);

  if (sidecar === undefined) return refused;
  const style = textStyle(sidecar.format);

  return {
    request: BurnRequest.Text({ subtitle: { codec: sidecar.format, style } }),
    text: { text: TextSource.Sidecar({ path: sidecar.readPath }), style },
  };
};

/**
 * The subtitle tracks of `file` as players see them; text tracks carry their WebVTT URL under
 * `base`, authorized by `token`. Media URLs carry the token because `<video>` and segment fetches
 * cannot set headers, in the parameter `withToken` puts it in.
 */
export const subtitleViews = (
  file: FileResolver.CheckedMediaFile,
  base: string,
  token: Redacted.Redacted,
  withToken: PlaybackToken.Interface["withToken"],
) =>
  subtitleTracks(file).map((track) => ({
    id: track.id,
    source: track.source,
    codec: track.codec,
    kind: track.kind,
    language: track.language,
    title: track.title,
    forced: track.forced,
    default: track.default,
    hearingImpaired: track.hearingImpaired,
    url:
      track.kind === "text"
        ? withToken(`${base}/media/subtitles/${file.fileId}/${track.id}.vtt`, token)
        : undefined,
  }));

const make = Effect.gen(function* () {
  const config = yield* MediaConfig.Service;
  const verifier = yield* PlaybackToken.Service;
  const sessions = yield* StreamSessions.Service;
  const capabilities = yield* TranscodeCapabilities.Service;
  const reporter = yield* PlaybackReporter.Service;
  const resolver = yield* FileResolver.Service;
  const keyframes = yield* KeyframeIndex.Service;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const remembered = yield* Ref.make<ReadonlyMap<PlaybackSessionId, Remembered>>(new Map());

  /**
   * What `sessionId` knows of its connection after `report`, kept for later negotiations; sessions
   * that have not negotiated on Auto for `LEARNED_FOR` are forgotten.
   */
  const remember = (sessionId: PlaybackSessionId, report: Report, now: number) =>
    Ref.modify(remembered, (all) => {
      const learned = learn(all.get(sessionId)?.learned ?? NOTHING_LEARNED, report);

      const kept = new Map(
        [...all].filter(([, entry]) => now - entry.at < Duration.toMillis(LEARNED_FOR)),
      );

      kept.set(sessionId, { learned, at: now });

      return [learned, kept] as const;
    });

  /**
   * What a negotiation on Auto of `file` asks the decision for. A stalled report is judged against
   * the stream the session has open of the file, or direct play of the file when it has none; the
   * session's limit then becomes a quality, tightened by the viewer's own cap.
   */
  const fit = Effect.fnUntraced(function* (
    grant: PlaybackToken.PlaybackGrant,
    file: FileResolver.CheckedMediaFile,
    request: NegotiateRequest,
    report: ConnectionReport,
  ) {
    const now = yield* Clock.currentTimeMillis;

    const reported = report.stalled
      ? Report.Stalled(
          Option.match(yield* sessions.openStream(grant), {
            onNone: () => ({
              demand: demandOf(
                PlaybackPlan.Direct({ audioIndex: undefined }),
                file.probe,
                file.sizeBytes,
              ),
              fetched: Fetched.Direct(),
              now,
            }),
            onSome: (open) => ({
              demand: demandOf(
                PlaybackPlan.Hls({
                  mode: modeOf(open.video, open.audio),
                  video: open.video,
                  audio: open.audio,
                }),
                file.probe,
                file.sizeBytes,
              ),
              fetched: Fetched.Hls({ requests: open.requests }),
              now,
            }),
          }),
        )
      : Report.Plain();

    const learned = yield* remember(grant.sessionId, reported, now);
    const limit = limitOf(learned);
    const track = selectAudio(file.probe, request.audioStreamIndex);

    const quality =
      limit === undefined || track === "missing"
        ? request.quality
        : tighter(
            request.quality,
            qualityWithin(limit, {
              audioBitrate: audioBitrate(hlsAudioPlan(request.capabilities, track), track),
              codec: outputTargets(request.capabilities, undefined)[0]?.codec ?? "h264",
            }),
          );

    yield* Effect.logInfo("PlaybackNegotiator.connection_fit").pipe(
      Effect.annotateLogs({
        fileId: grant.fileId,
        stalled: report.stalled,
        demand: Report.$is("Stalled")(reported) ? reported.demand : undefined,
        ceiling: learned.ceiling,
        estimate: learned.estimate,
        limit,
        maxHeight: quality?.maxHeight,
        maxBitrate: quality?.maxBitrate,
      }),
    );

    return { quality, connection: { limit, estimate: learned.estimate } } satisfies Fitted;
  });

  const negotiate = Effect.fn("PlaybackNegotiator.negotiate")(function* (
    request: NegotiateRequest,
  ) {
    const grant = yield* verifier.verify(request.token, PlaybackToken.PLAY);

    // A music track's ticket plays only on music's stream route.
    if (grant.resource !== "file") {
      return yield* new PlaybackTokenInvalid({
        reason: "wrong_purpose",
        message: "This ticket is for a song, not a movies file",
      });
    }

    const negotiation = yield* sessions.negotiate(grant);

    const file = yield* resolveInsideRoots(grant.fileId, { sidecars: true }).pipe(
      Effect.provideService(FileResolver.Service, resolver),
      Effect.provideService(MediaConfig.Service, config),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );

    yield* Effect.annotateCurrentSpan({ fileId: grant.fileId, sessionId: grant.sessionId });

    const burning =
      request.burnInSubtitle === undefined ? undefined : burningOf(file, request.burnInSubtitle);

    const burnSubtitle = burning?.request;

    const fitted =
      request.connection === undefined
        ? undefined
        : yield* fit(grant, file, request, request.connection);

    const quality = fitted === undefined ? request.quality : fitted.quality;

    const source = file.probe.video;

    const intent =
      source === undefined
        ? undefined
        : encodeIntent(file.probe, source, request.capabilities, {
            quality,
            burnSubtitle,
          });

    const asked =
      source === undefined || intent === undefined
        ? undefined
        : {
            scope: sourceScope(file.fileId, file.sizeBytes, file.modifiedAtMs, source.index),
            path: file.path,
            stream: source.index,
            source: sourceOf(source),
            intent,
            excluded: new Set<never>(),
          };

    // Direct play and copies are decided before anything waits on the capability service; only
    // an encode asks it, once per negotiation and within its budget, to identify the device and
    // probe what the cheapest chain still needs.
    const resolved = yield* Effect.cached(
      asked === undefined ? Effect.succeed(NOTHING_VERIFIED) : capabilities.resolve(asked),
    );

    const decide = Effect.fnUntraced(function* (copyVideo: boolean) {
      const options: DecisionOptions = {
        audioIndex: request.audioStreamIndex,
        capabilities: NOTHING_VERIFIED,
        quality,
        burnSubtitle,
        copyVideo,
      };

      return reachesEncode(decideWithin(file.probe, request.capabilities, options))
        ? decidePlayback(file.probe, request.capabilities, {
            ...options,
            capabilities: yield* resolved,
          })
        : decidePlayback(file.probe, request.capabilities, options);
    });

    const preferred = yield* decide(true);

    const copying = PlaybackPlan.$is("Hls")(preferred) && VideoPlan.$is("Copy")(preferred.video);

    const within = copying
      ? yield* keyframes.keyframesWithin(file, KEYFRAME_WAIT)
      : Option.none<KeyframeIndex.Keyframes>();

    const fallback = copying && Option.isNone(within) ? yield* decide(false) : undefined;

    // With no encode to stand in while the keyframes are read, the copy waits for them, as its
    // session would, so it is never started on a file its index says hides pictures.
    const copied =
      copying &&
      Option.isNone(within) &&
      (fallback === undefined || !PlaybackPlan.$is("Hls")(fallback))
        ? Option.some(yield* keyframes.keyframes(file))
        : within;

    // A copy shows every picture it carries, so a file that keeps pictures for decoding alone (a
    // key-frame trim's lead) would start on pictures its player never shows; it is encoded.
    const hides = Option.isSome(copied) && copied.value.hidesPictures;
    const encoded = hides ? (fallback ?? (yield* decide(false))) : fallback;

    const indexing =
      Option.isNone(copied) && encoded !== undefined && PlaybackPlan.$is("Hls")(encoded);

    if (indexing) {
      yield* Effect.logInfo("PlaybackNegotiator.encoding_while_indexing").pipe(
        Effect.annotateLogs({ fileId: grant.fileId }),
      );
    }

    if (hides) {
      yield* Effect.logInfo("PlaybackNegotiator.encoding_hidden_pictures").pipe(
        Effect.annotateLogs({ fileId: grant.fileId }),
      );
    }

    const plan = encoded !== undefined && (hides || indexing) ? encoded : preferred;

    const knownKeyframes =
      PlaybackPlan.$is("Hls")(plan) && VideoPlan.$is("Copy")(plan.video)
        ? Option.getOrUndefined(copied)
        : undefined;

    const video = file.probe.video;

    if (PlaybackPlan.$is("Unsupported")(plan) || video === undefined) {
      return yield* new UnsupportedPlayback({
        reason: PlaybackPlan.$is("Unsupported")(plan) ? plan.reason : "no-video-stream",
      });
    }

    const startSeconds = Math.min(
      request.startSeconds ?? 0,
      Math.max(0, file.probe.durationSeconds - 1),
    );

    const base = config.mediaBaseUrl;

    const subtitles = subtitleViews(file, base, request.token, verifier.withToken);

    const audioIndex = PlaybackPlan.$is("Direct")(plan)
      ? plan.audioIndex
      : PlaybackPlan.$is("Hls")(plan) && "index" in plan.audio
        ? plan.audio.index
        : undefined;

    const sourceAudio = file.probe.audio.find((track) => track.index === audioIndex);
    const transcodedAudio = PlaybackPlan.$is("Hls")(plan) && AudioPlan.$is("Aac")(plan.audio);

    const common = {
      durationSeconds: file.probe.durationSeconds,
      startSeconds,
      video: {
        codec: video.codec,
        width: video.width,
        height: video.height,
        dynamicRange: video.dynamicRange,
      },
      audio:
        sourceAudio === undefined
          ? undefined
          : {
              streamIndex: sourceAudio.index,
              codec: transcodedAudio ? "aac" : sourceAudio.codec,
              channels: transcodedAudio ? 2 : sourceAudio.channels,
            },
      subtitles,
      expiresAt: grant.expiresAt,
      connection: fitted?.connection,
    };

    if (PlaybackPlan.$is("Direct")(plan)) {
      if (yield* negotiation.direct) {
        yield* reporter.report(
          PlaybackReporter.PlaybackEvent.cases.ModeChosen.make({
            sessionId: grant.sessionId,
            userId: grant.userId,
            fileId: grant.fileId,
            mode: "direct",
          }),
        );
      }

      return {
        ...common,
        mode: "direct",
        url: verifier.withToken(`${base}/media/direct/${grant.fileId}`, request.token),
      } satisfies NegotiateResponse;
    }

    const startWith = (chosen: typeof plan, known: KeyframeIndex.Keyframes | undefined) =>
      negotiation
        .start({
          file,
          plan: chosen,
          client: request.capabilities,
          audioIndex: request.audioStreamIndex,
          startSeconds,
          quality,
          burnText: burning?.text,
          keyframes: known,
        })
        .pipe(Effect.map((started) => ({ started, chosen })));

    const { started } = yield* startWith(plan, knownKeyframes).pipe(
      Effect.catchTag("TranscodeCapacityReached", (full) =>
        indexing && PlaybackPlan.$is("Hls")(preferred)
          ? keyframes
              .keyframes(file)
              .pipe(
                Effect.flatMap((found) =>
                  found.hidesPictures ? Effect.fail(full) : startWith(preferred, found),
                ),
              )
          : Effect.fail(full),
      ),
    );

    return {
      ...common,
      video: deliveredVideo(started.video, video),
      transcode: started.transcode,
      mode: started.mode,
      burnedInSubtitle: burnSubtitle === undefined ? undefined : request.burnInSubtitle,
      streamId: started.streamId,
      generation: started.generation,
      url: verifier.withToken(
        `${base}/media/hls/${started.streamId}/${started.generation}/index.m3u8`,
        request.token,
      ),
    } satisfies NegotiateResponse;
  }, Effect.scoped);

  return Service.of({ negotiate });
});

/** The negotiator. */
export const layer: Layer.Layer<
  Service,
  never,
  | MediaConfig.Service
  | PlaybackToken.Service
  | StreamSessions.Service
  | TranscodeCapabilities.Service
  | PlaybackReporter.Service
  | FileResolver.Service
  | KeyframeIndex.Service
  | FileSystem.FileSystem
  | Path.Path
> = Layer.effect(Service, make);
