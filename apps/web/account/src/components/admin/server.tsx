import { TranscodeLabels } from "@lar-media/sdk/effect";
import { usePlatform, usePlatformQuery } from "@lar-media/sdk/react";
import { Skeleton } from "@lar-media/ui/components/skeleton";
import { describeFailure } from "@lar-media/ui/lib/failure";
import { Match } from "effect";
import { CircleCheck, CirclePause, CircleX } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

import { PageHeader } from "@/components/page-header";

import { useNow } from "@lar-media/ui/lib/use-now";
import { useActions } from "./action";
import { CopyField, Failed, ScreenQr, formatTime } from "./parts";
import type { ServerStatus, UpdatesStatus } from "./types";
import { UpdateCheckSwitch, UpdateNotice } from "./updates";

/**
 * The media server reports itself every five minutes while nothing changes; two missed reports
 * mean it stopped.
 */
const STALE_MS = 10 * 60 * 1000;

const NOW_EVERY_MS = 30_000;

type Reported = NonNullable<ServerStatus>;

type Transcoding = Reported["transcoding"];

/** What the server page shows. */
export type ServerState =
  | { readonly kind: "loading" }
  | { readonly kind: "failed"; readonly message: string; readonly retry: () => void }
  | { readonly kind: "ready"; readonly status: ServerStatus };

/** Whether the media server is running, as its last report says. */
type Health = "checking" | "never" | "down" | "up";

const healthOf = (state: ServerState, now: number): Health => {
  if (state.kind !== "ready") return "checking";

  if (state.status === null) return "never";

  return now - state.status.reportedAt > STALE_MS ? "down" : "up";
};

const HEALTH_LABELS: Readonly<Record<Health, string>> = {
  checking: "checking…",
  never: "media service has not reported",
  down: "media service not responding",
  up: "media service running",
};

const hostOf = (url: string): string => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

/**
 * Server: a newer Lar release when there is one, whether the media service runs, its GPU and what
 * it was shown to do, its streams, where, the household's address as a QR code, and the switch for
 * the daily update check.
 */
export function ServerScreen({
  mediaUrl,
  databaseUrl,
}: {
  readonly mediaUrl: string;
  /** The core's Convex address. */
  readonly databaseUrl: string;
}) {
  const platform = usePlatform();
  const status = usePlatformQuery(platform.core.server.status, {});
  const info = usePlatformQuery(platform.core.server.info, {});
  const updates = usePlatformQuery(platform.core.server.updates.status, {});
  const actions = useActions<"updates">();
  const now = useNow(NOW_EVERY_MS);

  const state = Match.value(status).pipe(
    Match.discriminatorsExhaustive("status")({
      loading: (): ServerState => ({ kind: "loading" }),
      error: ({ error, retry }): ServerState => ({
        kind: "failed",
        message: describeFailure(error),
        retry,
      }),
      success: ({ data }): ServerState => ({ kind: "ready", status: data }),
    }),
  );

  return (
    <ServerView
      state={state}
      databaseVersion={info.status === "success" ? info.data.version : null}
      updates={updates.status === "success" ? updates.data : null}
      savingUpdates={actions.running === "updates"}
      onUpdates={(enabled) =>
        void actions.run(
          "updates",
          () => platform.core.server.updates.configure({ enabled }),
          enabled ? "Update checks are on" : "Update checks are off",
        )
      }
      mediaUrl={mediaUrl}
      databaseUrl={databaseUrl}
      now={now}
    />
  );
}

/** The server page while the media service's report loads. */
export function ServerSkeleton({ mediaUrl }: { readonly mediaUrl: string }) {
  return (
    <>
      <ServerHeader mediaUrl={mediaUrl} health="checking" />
      <ReportsSkeleton />
      <ServerAddress url={mediaUrl} />
    </>
  );
}

function ServerHeader({
  mediaUrl,
  health,
}: {
  readonly mediaUrl: string;
  readonly health: Health;
}) {
  return (
    <PageHeader
      title="Server"
      facts={
        <span className="font-sans text-label/label">
          {hostOf(mediaUrl)} · {HEALTH_LABELS[health]}
        </span>
      }
    />
  );
}

/** The reports while they load: hardware transcoding, then the six settings rows. */
function ReportsSkeleton() {
  return (
    <div role="status" aria-label="Loading" className="flex flex-col gap-6">
      <div aria-hidden className="flex flex-col gap-1.5">
        <div className="flex items-center gap-2">
          <Skeleton className="h-5 w-40 rounded-bar" />
          <Skeleton className="h-4 w-20 rounded-bar" />
        </div>
        <Skeleton className="h-3.5 w-56 max-w-full rounded-bar" />
      </div>
      <div aria-hidden className="flex flex-col divide-y divide-hairline">
        {[0, 1, 2, 3, 4, 5].map((row) => (
          <div key={row} className="flex h-11 items-center justify-between gap-6">
            <Skeleton className="h-4 w-28 rounded-bar" />
            <Skeleton className="h-3.5 w-40 max-w-full rounded-bar" />
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * The server page for each {@link ServerState}, opening with a newer release when the update
 * check found one and ending with its switch.
 */
export function ServerView({
  state,
  databaseVersion,
  updates,
  savingUpdates,
  onUpdates,
  mediaUrl,
  databaseUrl,
  now,
}: {
  readonly state: ServerState;
  /** The core's version, once known. */
  readonly databaseVersion: string | null;
  /** The update check's switch and findings, once known. */
  readonly updates: UpdatesStatus | null;
  readonly savingUpdates: boolean;
  readonly onUpdates: (enabled: boolean) => void;
  readonly mediaUrl: string;
  readonly databaseUrl: string;
  readonly now: number;
}) {
  const health = healthOf(state, now);

  return (
    <>
      <ServerHeader mediaUrl={mediaUrl} health={health} />
      {updates === null ? null : <UpdateNotice status={updates} />}
      <ServerBody
        state={state}
        health={health}
        databaseVersion={databaseVersion}
        mediaUrl={mediaUrl}
        databaseUrl={databaseUrl}
        now={now}
      />
      <ServerAddress url={mediaUrl} />
      {updates === null ? null : (
        <UpdateCheckSwitch status={updates} saving={savingUpdates} onChange={onUpdates} />
      )}
    </>
  );
}

/**
 * The address the household's apps connect to, as a QR code and a copy field: a phone that scans
 * it opens the server, and the Lar apps connect to it.
 */
function ServerAddress({ url }: { readonly url: string }) {
  return (
    <section aria-label="Server address" className="flex flex-wrap items-start gap-x-6 gap-y-4">
      <ScreenQr value={url} label="Server address" />
      <div className="flex min-w-0 flex-1 basis-60 flex-col gap-2">
        <h2 className="font-sans text-body/body font-semibold text-text">Server address</h2>
        <CopyField value={url} label="Server address" />
      </div>
    </section>
  );
}

/** What the server page shows under its header for each {@link ServerState}. */
function ServerBody({
  state,
  health,
  databaseVersion,
  mediaUrl,
  databaseUrl,
  now,
}: {
  readonly state: ServerState;
  readonly health: Health;
  readonly databaseVersion: string | null;
  readonly mediaUrl: string;
  readonly databaseUrl: string;
  readonly now: number;
}) {
  return Match.value(state).pipe(
    Match.discriminatorsExhaustive("kind")({
      loading: () => <ReportsSkeleton />,
      failed: ({ message, retry }) => <Failed message={message} retry={retry} />,
      ready: ({ status }) => (
        <Reports
          status={status}
          health={health}
          databaseVersion={databaseVersion}
          mediaUrl={mediaUrl}
          databaseUrl={databaseUrl}
          now={now}
        />
      ),
    }),
  );
}

function Reports({
  status,
  health,
  databaseVersion,
  mediaUrl,
  databaseUrl,
  now,
}: {
  readonly status: ServerStatus;
  readonly health: Health;
  readonly databaseVersion: string | null;
  readonly mediaUrl: string;
  readonly databaseUrl: string;
  readonly now: number;
}) {
  const live = health === "up" ? status : null;

  return (
    <>
      <div className="flex min-w-0 flex-col gap-0.5">
        <div className="flex items-center gap-2">
          <h2 className="font-sans text-body/body font-semibold text-text">Hardware transcoding</h2>
          <HardwareBadge transcoding={live?.transcoding ?? null} />
        </div>
        {status === null ? null : <Transcoder transcoding={status.transcoding} now={now} />}
      </div>
      <dl className="flex flex-col divide-y divide-hairline">
        <Setting label="Playing now">{live === null ? "—" : String(live.activeStreams)}</Setting>
        <Setting label="Streams stopping">
          {live === null ? "—" : String(live.runsAwaitingExit)}
        </Setting>
        <Setting label="Media service">
          {status === null ? mediaUrl : `${mediaUrl} · ${status.version}`}
        </Setting>
        <Setting label="Running since">
          {status === null ? "—" : formatTime(status.startedAt)}
        </Setting>
        <Setting label="Last report">
          {status === null ? "—" : formatTime(status.reportedAt)}
        </Setting>
        <Setting label="Database">
          {databaseVersion === null ? databaseUrl : `${databaseUrl} · ${databaseVersion}`}
        </Setting>
      </dl>
    </>
  );
}

/**
 * Each GPU, one line per render node, with the APIs ffmpeg opened it through and its userspace
 * driver, then how many capabilities are verified and unsupported and which are quarantined now.
 * The full list is the CLI's (`lar admin server status`).
 */
function Transcoder({
  transcoding,
  now,
}: {
  readonly transcoding: Transcoding;
  readonly now: number;
}) {
  const devices = TranscodeLabels.devicesOf(transcoding.devices);
  const counts = TranscodeLabels.capabilityCounts(transcoding.capabilities, now);

  return (
    <div className="flex min-w-0 flex-col gap-0.5 font-mono text-caption/caption text-text-muted">
      {devices.length === 0 ? <p>CPU only</p> : null}
      {devices.map((device) => (
        <p key={device.node} className="truncate">
          {[
            device.label,
            device.apis.length === 0 ? "not opened" : device.apis.join(", "),
            device.driver,
          ]
            .filter((part) => part !== null)
            .join(" · ")}
        </p>
      ))}
      <p className="flex items-center gap-3">
        <Count icon={CircleCheck} count={counts.verified} label="verified" />
        <Count icon={CircleX} count={counts.unsupported} label="unsupported" />
        {counts.quarantined.length === 0 ? null : (
          <Count icon={CirclePause} count={counts.quarantined.length} label="quarantined" />
        )}
      </p>
      {counts.quarantined.map(({ key, endsAt }) => (
        <p key={key} className="flex items-center gap-1 truncate">
          <CirclePause aria-hidden className="size-3.5 shrink-0" strokeWidth={1.75} />
          {`${key} · until ${endsAt === "restart" ? "restart" : formatTime(endsAt)}`}
        </p>
      ))}
    </div>
  );
}

function Count({
  icon: Icon,
  count,
  label,
}: {
  readonly icon: LucideIcon;
  readonly count: number;
  readonly label: string;
}) {
  return (
    <span className="flex items-center gap-1" title={label}>
      <Icon aria-hidden className="size-3.5" strokeWidth={1.75} />
      {count}
      <span className="sr-only">{label}</span>
    </span>
  );
}

/** Detected when ffmpeg opened a GPU, not detected when none, unknown while nothing reports. */
function HardwareBadge({ transcoding }: { readonly transcoding: Transcoding | null }) {
  const detected = transcoding?.devices.some((device) => device.opened) === true;

  if (transcoding === null) {
    return (
      <span className="flex h-5 items-center gap-1.25 rounded-pill bg-danger/14 px-1.75 font-sans text-caption/caption font-semibold text-danger">
        <span aria-hidden className="size-1.25 rounded-pill bg-current" />
        Unknown
      </span>
    );
  }

  return (
    <span className="font-sans text-label/label text-text-muted">
      {detected ? "Detected" : "Not detected"}
    </span>
  );
}

function Setting({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <div className="flex h-11 shrink-0 items-center justify-between gap-6">
      <dt className="shrink-0 font-sans text-label/label font-medium text-text">{label}</dt>
      <dd className="truncate font-mono text-caption/caption text-text">{children}</dd>
    </div>
  );
}
