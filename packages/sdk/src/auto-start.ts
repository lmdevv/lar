import type { NegotiateResponse, PlaybackQuality } from "@lar-media/contracts/media-playback";
import { Data, Option, Schema } from "effect";

/**
 * Player-agnostic Auto startup ceiling and short-lived connection hint policy.
 *
 * Household sessions start uncapped so local playback opens at full quality; guest sessions start
 * under a bitrate ceiling until the device observes enough throughput or a recent cached hint says
 * the connection can carry full quality. Hints store only connection class, bitrate limit, and
 * expiry time, never account identity, links, or media titles.
 */

/** Initial bitrate ceiling in bits per second for a guest session with no valid connection hint. */
export const DEFAULT_GUEST_STARTUP_BITRATE = 4_000_000;

/** Lower startup bitrate ceiling in bits per second used when stepping down a slow startup. */
export const STEP_DOWN_STARTUP_BITRATE = 2_000_000;

/** Observed throughput or connection limit in bits per second above which Auto starts uncapped. */
export const UNCAPPED_THRESHOLD_BPS = 10_000_000;

/** Lifetime of a stored connection hint in milliseconds. */
export const HINT_TTL_MS = 30 * 60 * 1000;

/** Sustained playing time in milliseconds before a player records a connection hint. */
export const OBSERVE_PLAYING_MS = 30_000;

const MIN_STEP_DOWN_HEIGHT = 480;

const MIN_INFERRED_HEIGHT = 720;

const MIN_HINT_BITRATE = 1_000_000;

const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));

const CappedConnectionHint = Schema.Struct({
  kind: Schema.Literal("capped"),
  maxBitrate: PositiveInt,
  expiresAtMs: Schema.Finite,
});

const UncappedConnectionHint = Schema.Struct({
  kind: Schema.Literal("uncapped"),
  expiresAtMs: Schema.Finite,
});

/**
 * Schema for a short-lived device connection hint used by Auto startup. Capped hints require a
 * positive integer `maxBitrate`; no identity, link, or title fields exist on the schema.
 */
export const ConnectionHint = Schema.Union([CappedConnectionHint, UncappedConnectionHint]);

/** A short-lived device connection hint used by Auto startup. */
export type ConnectionHint = typeof ConnectionHint.Type;

const SerializedConnectionHint = Schema.fromJsonString(ConnectionHint);

const decodeHintOption = Schema.decodeUnknownOption(SerializedConnectionHint);

const encodeHintSync = Schema.encodeSync(SerializedConnectionHint);

/**
 * Parses a JSON-encoded `ConnectionHint` from storage and checks it against `nowMs`. Returns
 * `null` for missing, malformed, expired (`expiresAtMs <= nowMs`), or schema-invalid payloads.
 */
export const decodeConnectionHint = (raw: string | null, nowMs: number): ConnectionHint | null => {
  if (raw === null || !Number.isFinite(nowMs)) return null;

  const parsed = decodeHintOption(raw);

  if (Option.isNone(parsed)) return null;

  return parsed.value.expiresAtMs > nowMs ? parsed.value : null;
};

/** Encodes a `ConnectionHint` into its JSON string storage representation. */
export const encodeConnectionHint = (hint: ConnectionHint): string => encodeHintSync(hint);

/** Bitrate ceiling applied to an Auto negotiation before playback has established throughput. */
export type StartupCeiling = Data.TaggedEnum<{
  /** Allow the media service to start at the best stream the client can play. */
  Uncapped: {};
  /** Cap the stream's bitrate in bits per second without capping resolution. */
  Capped: { readonly maxBitrate: number };
}>;

/** Constructors and matchers for `StartupCeiling`. */
export const StartupCeiling = Data.taggedEnum<StartupCeiling>();

/** Inputs for choosing the initial Auto startup ceiling of a session. */
export interface InitialCeilingOptions {
  /** Whether playback belongs to a guest link rather than a household session. */
  readonly guest: boolean;
  /** Previously cached connection hint on this device, if any. */
  readonly hint: ConnectionHint | null;
  /** Current wall-clock time in milliseconds since the Unix epoch. */
  readonly nowMs: number;
}

/**
 * Chooses the initial Auto startup ceiling for a playback session. Household sessions always start
 * uncapped; guest sessions follow a valid unexpired hint or default to
 * `DEFAULT_GUEST_STARTUP_BITRATE`.
 */
export const initialCeiling = ({ guest, hint, nowMs }: InitialCeilingOptions): StartupCeiling => {
  if (!guest) return StartupCeiling.Uncapped();

  if (hint !== null && Number.isFinite(nowMs) && hint.expiresAtMs > nowMs) {
    if (hint.kind === "uncapped") return StartupCeiling.Uncapped();

    if (Number.isInteger(hint.maxBitrate) && hint.maxBitrate > 0) {
      return StartupCeiling.Capped({ maxBitrate: hint.maxBitrate });
    }
  }

  return StartupCeiling.Capped({ maxBitrate: DEFAULT_GUEST_STARTUP_BITRATE });
};

/**
 * Steps a startup ceiling down to `STEP_DOWN_STARTUP_BITRATE` when startup is too slow. Returns
 * `null` when the delivered picture is already 480p or smaller, or when `current` is already at or
 * below `STEP_DOWN_STARTUP_BITRATE`.
 */
export const stepDownCeiling = (
  current: StartupCeiling,
  deliveredHeight?: number,
): StartupCeiling | null => {
  if (deliveredHeight !== undefined && deliveredHeight <= MIN_STEP_DOWN_HEIGHT) {
    return null;
  }

  return StartupCeiling.$match(current, {
    Uncapped: () => StartupCeiling.Capped({ maxBitrate: STEP_DOWN_STARTUP_BITRATE }),
    Capped: ({ maxBitrate }) =>
      maxBitrate <= STEP_DOWN_STARTUP_BITRATE
        ? null
        : StartupCeiling.Capped({ maxBitrate: STEP_DOWN_STARTUP_BITRATE }),
  });
};

/**
 * Converts a `StartupCeiling` into the bitrate-only `PlaybackQuality` cap sent on negotiation.
 * Leaves `maxHeight` unset so lightweight 1080p files can still direct play or stream copy.
 */
export const qualityForCeiling = (ceiling: StartupCeiling): Option.Option<PlaybackQuality> =>
  StartupCeiling.$match(ceiling, {
    Uncapped: () => Option.none(),
    Capped: ({ maxBitrate }) => Option.some({ maxBitrate }),
  });

/** Session observations used to derive a reusable connection hint after playback settles. */
export interface SessionHintOptions {
  /** Current wall-clock time in milliseconds since the Unix epoch. */
  readonly nowMs: number;
  /** Player-observed download throughput in bits per second, when available. */
  readonly observedBps?: number | null | undefined;
  /** Delivery mode of the negotiated stream (`direct`, `copy`, or a transcode mode). */
  readonly deliveredMode: NegotiateResponse["mode"];
  /** Delivered video height in pixels. */
  readonly deliveredHeight: number;
  /** Active startup ceiling for the session. */
  readonly ceiling: StartupCeiling;
  /** Connection limit reported by the media service after stalls (`connection.limit`), if any. */
  readonly connectionLimitBps?: number | undefined;
}

/**
 * Derives a short-lived `ConnectionHint` from a settled Auto playback session, or `null` when the
 * session does not provide reliable evidence about the connection (such as direct-playing a small
 * sub-720p source).
 */
export const hintFromSession = ({
  nowMs,
  observedBps,
  deliveredMode,
  deliveredHeight,
  ceiling,
  connectionLimitBps,
}: SessionHintOptions): ConnectionHint | null => {
  if (!Number.isFinite(nowMs)) return null;

  const expiresAtMs = nowMs + HINT_TTL_MS;

  if (connectionLimitBps !== undefined && Number.isFinite(connectionLimitBps)) {
    if (connectionLimitBps >= UNCAPPED_THRESHOLD_BPS) {
      return { kind: "uncapped", expiresAtMs };
    }

    return {
      kind: "capped",
      maxBitrate: Math.max(MIN_HINT_BITRATE, Math.round(connectionLimitBps)),
      expiresAtMs,
    };
  }

  if (
    observedBps !== undefined &&
    observedBps !== null &&
    Number.isFinite(observedBps) &&
    observedBps >= UNCAPPED_THRESHOLD_BPS
  ) {
    return { kind: "uncapped", expiresAtMs };
  }

  return StartupCeiling.$match(ceiling, {
    Capped: ({ maxBitrate }): ConnectionHint | null => {
      if (deliveredMode === "direct" && deliveredHeight < MIN_INFERRED_HEIGHT) {
        return null;
      }

      return { kind: "capped", maxBitrate, expiresAtMs };
    },
    Uncapped: (): ConnectionHint | null =>
      deliveredHeight >= MIN_INFERRED_HEIGHT ? { kind: "uncapped", expiresAtMs } : null,
  });
};
