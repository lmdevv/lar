import type { NegotiateResponse } from "@lar-media/contracts/media-playback";
import { Option, Schema } from "effect";

const DEFAULT_GUEST_STARTUP_BITRATE = 4_000_000;

const STEP_DOWN_STARTUP_BITRATE = 2_000_000;

const UNCAPPED_THRESHOLD_BPS = 10_000_000;

const HINT_TTL_MS = 30 * 60 * 1000;

/** Continuous playback needed before reusing a connection estimate. */
export const OBSERVE_PLAYING_MS = 30_000;

const ConnectionHint = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("capped"),
    maxBitrate: Schema.Int.check(Schema.isGreaterThan(0)),
    expiresAtMs: Schema.Finite,
  }),
  Schema.Struct({ kind: Schema.Literal("uncapped"), expiresAtMs: Schema.Finite }),
]);

/** A short-lived estimate for this device, independent of the viewer and movie. */
export type ConnectionHint = typeof ConnectionHint.Type;

const serialized = Schema.fromJsonString(ConnectionHint);

const decode = Schema.decodeOption(serialized);

const encode = Schema.encodeSync(serialized);

/** Ignore missing, malformed or expired storage entries. */
export const decodeConnectionHint = (raw: string | null, nowMs: number): ConnectionHint | null => {
  if (raw === null || !Number.isFinite(nowMs)) return null;
  const parsed = decode(raw);

  return Option.isSome(parsed) && parsed.value.expiresAtMs > nowMs ? parsed.value : null;
};

/** Serialize only the connection fields for device storage. */
export const encodeConnectionHint = (hint: ConnectionHint): string => encode(hint);

/** Auto caps bitrate alone so lightweight high-resolution files can still play directly. */
export type StartupCeiling = { readonly maxBitrate: number } | undefined;

/** Household playback starts uncapped. Guests use a fresh hint or the first-visit budget. */
export const initialCeiling = ({
  guest,
  hint,
  nowMs,
}: {
  readonly guest: boolean;
  readonly hint: ConnectionHint | null;
  readonly nowMs: number;
}): StartupCeiling => {
  if (!guest) return undefined;

  if (hint === null || !Number.isFinite(nowMs) || hint.expiresAtMs <= nowMs) {
    return { maxBitrate: DEFAULT_GUEST_STARTUP_BITRATE };
  }

  return hint.kind === "uncapped" ? undefined : { maxBitrate: hint.maxBitrate };
};

/** No lower startup option is available at 480p or below, or when the budget is already lower. */
export const stepDownCeiling = (
  current: StartupCeiling,
  deliveredHeight?: number,
): NonNullable<StartupCeiling> | null => {
  if (deliveredHeight !== undefined && deliveredHeight <= 480) return null;

  if (current && current.maxBitrate <= STEP_DOWN_STARTUP_BITRATE) return null;

  return { maxBitrate: STEP_DOWN_STARTUP_BITRATE };
};

/** A server limit takes precedence over measured throughput and the negotiated picture. */
export const hintFromSession = ({
  nowMs,
  observedBps,
  deliveredMode,
  deliveredHeight,
  ceiling,
  connectionLimitBps,
}: {
  readonly nowMs: number;
  readonly observedBps?: number | null;
  readonly deliveredMode: NegotiateResponse["mode"];
  readonly deliveredHeight: number;
  readonly ceiling: StartupCeiling;
  readonly connectionLimitBps?: number | undefined;
}): ConnectionHint | null => {
  if (!Number.isFinite(nowMs)) return null;
  const expiresAtMs = nowMs + HINT_TTL_MS;
  const uncapped = { kind: "uncapped", expiresAtMs } as const;

  if (connectionLimitBps !== undefined && Number.isFinite(connectionLimitBps)) {
    return connectionLimitBps >= UNCAPPED_THRESHOLD_BPS
      ? uncapped
      : {
          kind: "capped",
          maxBitrate: Math.max(1_000_000, Math.round(connectionLimitBps)),
          expiresAtMs,
        };
  }

  if (Number.isFinite(observedBps) && (observedBps ?? 0) >= UNCAPPED_THRESHOLD_BPS) return uncapped;

  if (!ceiling) return deliveredHeight >= 720 ? uncapped : null;

  if (deliveredMode === "direct" && deliveredHeight < 720) return null;

  return { kind: "capped", maxBitrate: ceiling.maxBitrate, expiresAtMs };
};
