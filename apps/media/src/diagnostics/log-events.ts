import type { PlaybackApp } from "@lar-media/contracts/diagnostics";

import type { PlaybackGrant } from "../playback/playback-grants.ts";

/** Log messages of playback events, and of the decisions music devices report. */
export const LogEvent = {
  streamStarted: "Stream.started",
  streamMoved: "Stream.moved",
  streamReleased: "Stream.released",
  streamResumed: "Stream.resumed",
  streamYielded: "Stream.yielded",
  resumeRefused: "Stream.resume_refused",
  streamEnded: "Stream.ended",
  modeChanged: "Stream.mode_changed",
  encoderFailed: "StreamSessions.encoder_failed",
  downloadServed: "MediaRoutes.download",
  segmentServed: "MediaRoutes.segment",
  slowSegment: "MediaRoutes.slow_segment",
  requestFailed: "MediaRoutes.request_failed",
  requestAfterSessionEnded: "MediaRoutes.request_after_session_ended",
  requestFailuresSuppressed: "MediaRoutes.request_failures_suppressed",
  playerAttached: "Player.attached",
  startupEnded: "Player.startup_ended",
  bufferingStarted: "Player.buffering_started",
  bufferingEnded: "Player.buffering_ended",
  playerError: "Player.error",
  droppedFrames: "Player.dropped_frames",
  fragmentLoaded: "Player.fragment_loaded",
  recovery: "Player.recovery",
  viewerActed: "Player.viewer_acted",
  driftSampled: "Player.drift_sampled",
  ticketRenewal: "Player.ticket_renewal",
  unplayable: "Player.unplayable",
  eventsDropped: "Player.events_dropped",
  musicStream: "MusicRoutes.stream",
  musicTicketRefused: "MusicRoutes.ticket_refused",
  musicOutsideLibrary: "MusicRoutes.outside_library",
  musicTranscodeFailed: "MusicRoutes.transcode_failed",
  musicTranscodeFallback: "MusicRoutes.transcode_fallback",
  musicOffsetRunsBusy: "MusicRoutes.offset_runs_busy",
  musicCatalogUnavailable: "MusicRoutes.catalog_unavailable",
  musicFileMissing: "MusicRoutes.file_missing",
  musicFileUnreadable: "MusicRoutes.file_unreadable",
  musicLiveFailed: "MusicResponses.live_failed",
  musicTranscoded: "Transcoder.transcoded",
  connectRequest: "Connect.request",
  connectSuperseded: "Connect.superseded",
  connectLead: "Connect.lead",
  connectLocalQueue: "Connect.local_queue",
  moveUnanswered: "Connect.move_unanswered",
  jamFollow: "Jam.follow",
  jamCorrections: "Jam.corrections",
  lockScreenIgnored: "LockScreen.press_ignored",
  deviceEventsDropped: "Device.events_dropped",
} as const;

/** A log message of a playback event. */
export type LogEvent = (typeof LogEvent)[keyof typeof LogEvent];

/** A request, segment load, or stall at least this long is slow and logs at `WARN`. */
export const SLOW_MS = 1000;

/** A wait at least this long for a playback session to start playing logs at `WARN`. */
export const SLOW_STARTUP_MS = 5000;

/**
 * How many of a playback session's first segment loads log as startup loads, at `INFO` when fast. The quick start cuts the
 * first 8 s into 1, 1, 2, 2, and 2 s segments, then 4 s ones, and hls.js buffers 30 s ahead, so
 * the player's first buffer takes about 11 loads.
 */
export const STARTUP_FRAGMENTS = 12;

/** The session fields of a verified playback grant, for a record's annotations. */
export const grantAnnotations = (grant: Pick<PlaybackGrant, "sessionId" | "userId">) => ({
  sessionId: grant.sessionId,
  userId: grant.userId,
});

/** The app a grant's ticket plays for: a music track's ticket is music's, a file's movies'. */
export const appOf = (grant: Pick<PlaybackGrant, "resource">): PlaybackApp =>
  grant.resource === "track" ? "music" : "movies";
