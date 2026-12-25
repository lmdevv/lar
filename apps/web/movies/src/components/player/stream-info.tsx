import type {
  DynamicRange,
  NegotiateResponse,
  TranscodeChange,
} from "@lar-media/contracts/media-playback";
import type { HdrFormat, MediaFile } from "@lar-media/contracts/models/catalog";
import { MediaLabels, TranscodeLabels } from "@lar-media/sdk/effect";
import { useLiveValue } from "@lar-media/ui/lib/live-value";
import type { LiveValue } from "@lar-media/ui/lib/live-value";
import { cn } from "@lar-media/ui/lib/utils";
import { XIcon } from "lucide-react";

const { channelLabel, codecLabel, dolbyVisionProfile } = MediaLabels;

const { reasonLabel, stageLabel } = TranscodeLabels;

type Rung = "direct" | "remux" | "transcode";

const rungOf = (mode: NegotiateResponse["mode"]): Rung => {
  if (mode === "direct") return "direct";

  return mode === "remux" || mode === "audio-transcode" ? "remux" : "transcode";
};

const HDR_LABELS = {
  none: "SDR",
  hdr10: "HDR10",
  hdr10plus: "HDR10+",
  hlg: "HLG",
  dolby_vision: "Dolby Vision",
} as const satisfies Record<HdrFormat, string>;

const RANGE_LABELS = {
  sdr: "SDR",
  hdr10: "HDR10",
  hlg: "HLG",
  "dolby-vision": "Dolby Vision",
} as const satisfies Record<DynamicRange, string>;

const RUNG_DISPLAY = {
  direct: { label: "Direct", text: "text-text-muted", dot: null },
  remux: { label: "Remux", text: "text-text", dot: "bg-text-muted" },
  transcode: { label: "Transcode", text: "text-warning", dot: "bg-warning" },
} as const satisfies Record<
  Rung,
  { readonly label: string; readonly text: string; readonly dot: string | null }
>;

const sizeLabel = (width: number, height: number): string => {
  if (width >= 3200 || height >= 2000) return "4K";

  return `${String(height)}p`;
};

const megabits = (bitsPerSecond: number): string => (bitsPerSecond / 1_000_000).toFixed(1);

const pad = (part: number): string => String(part).padStart(2, "0");

/** `21:04 · probe failed too · tonemap.qsv`: when, why, and what the stream keeps off from then on. */
const changeLine = (change: TranscodeChange): string => {
  const at = new Date(change.at);
  const [first, ...rest] = change.excluded;

  return [
    `${pad(at.getHours())}:${pad(at.getMinutes())}`,
    reasonLabel(change.reason),
    ...(first === undefined
      ? []
      : [rest.length === 0 ? first : `${first} +${String(rest.length)}`]),
  ].join(" · ");
};

/** One line of a row, keyed apart from lines that read the same, such as two like changes. */
interface Line {
  readonly key: string;
  readonly text: string;
}

const lineOf = (text: string): Line => ({ key: text, text });

interface Row {
  readonly label: string;
  readonly lines: ReadonlyArray<Line>;
  /** The first line is where the rest came from, such as the source of a transcoded video. */
  readonly fromFirst?: true;
}

const CONTAINER_LABELS = new Map([
  ["mkv", "MKV"],
  ["mp4", "MP4"],
  ["mov", "MOV"],
  ["webm", "WebM"],
  ["avi", "AVI"],
  ["ts", "MPEG-TS"],
]);

const streamInfoRows = (
  file: MediaFile,
  stream: NegotiateResponse,
  bufferedAheadSeconds: number,
): ReadonlyArray<Row> => {
  const source = file.probe.video[0];

  const copiedVideo =
    stream.mode === "direct" || stream.mode === "remux" || stream.mode === "audio-transcode";

  const sourceVideo =
    source === undefined
      ? null
      : [
          `${codecLabel(source.codec)}${(source.bitDepth ?? 8) > 8 ? ` ${String(source.bitDepth)}-bit` : ""}`,
          sizeLabel(source.width, source.height),
          source.dolbyVision === undefined
            ? HDR_LABELS[source.hdr]
            : `Dolby Vision ${dolbyVisionProfile(source.dolbyVision)}`,
        ].join(" · ");

  const outputVideo = [
    codecLabel(stream.video.codec),
    sizeLabel(stream.video.width, stream.video.height),
    RANGE_LABELS[stream.video.dynamicRange],
  ].join(" · ");

  const sourceAudio = file.probe.audio.find((track) => track.index === stream.audio?.streamIndex);

  const audio =
    stream.audio === undefined
      ? "None"
      : [
          [codecLabel(stream.audio.codec), channelLabel(stream.audio.channels)]
            .filter((part) => part !== null)
            .join(" "),
          ...(sourceAudio?.bitRate === null || sourceAudio === undefined
            ? []
            : [`${String(Math.round(sourceAudio.bitRate / 1000))} kb/s`]),
          stream.mode === "audio-transcode" || !copiedVideo ? "converted" : "copy",
        ].join(" · ");

  const container =
    CONTAINER_LABELS.get(file.probe.container) ?? file.probe.container.toUpperCase();

  const stages = stream.transcode?.stages ?? [];
  const changes = stream.transcode?.changes ?? [];
  const estimate = stream.connection?.estimate;
  const limit = stream.connection?.limit;

  // On Auto after a stall: the connection's speed as the media service read it, and the limit the
  // stream was fitted under.
  const connection = [
    ...(estimate === undefined ? [] : [`${megabits(estimate)} Mb/s`]),
    ...(limit === undefined ? [] : [`limit ${megabits(limit)} Mb/s`]),
  ];

  const rows: ReadonlyArray<Row> = [
    ...(file.versionName === null ? [] : [{ label: "Version", lines: [lineOf(file.versionName)] }]),
    copiedVideo || sourceVideo === null
      ? { label: "Video", lines: [lineOf(sourceVideo ?? outputVideo)] }
      : {
          label: "Video",
          lines: [lineOf(sourceVideo), lineOf(`→ ${outputVideo}`)],
          fromFirst: true,
        },
    ...(stages.length === 0
      ? []
      : [
          {
            label: "Stages",
            lines: stages.map((stage, index) => ({
              key: `${String(index)}:${stage.impl}`,
              text: stageLabel(stage),
            })),
          },
        ]),
    ...(changes.length === 0
      ? []
      : [
          {
            label: "Changed",
            lines: changes.map((change, index) => ({
              key: `${String(change.generation)}:${String(index)}`,
              text: changeLine(change),
            })),
          },
        ]),
    { label: "Audio", lines: [lineOf(audio)] },
    {
      label: "Container",
      lines: [lineOf(stream.mode === "direct" ? container : `${container} → HLS fMP4`)],
    },
    {
      label: "Bitrate",
      lines: [
        lineOf(
          [
            ...(file.probe.bitRate === null ? [] : [`${megabits(file.probe.bitRate)} Mb/s`]),
            `buffer ${String(Math.round(bufferedAheadSeconds))} s`,
          ].join(" · "),
        ),
      ],
    },
    ...(connection.length === 0
      ? []
      : [{ label: "Connection", lines: [lineOf(connection.join(" · "))] }]),
  ];

  return rows;
};

/** The floating panel under the info button. */
export function StreamInfo({
  file,
  stream,
  bufferedAhead,
  onClose,
  className,
}: {
  readonly file: MediaFile;
  readonly stream: NegotiateResponse;
  /** Seconds buffered ahead of the position. */
  readonly bufferedAhead: LiveValue<number>;
  readonly onClose: () => void;
  readonly className?: string;
}) {
  const rung = rungOf(stream.mode);
  const rungDisplay = RUNG_DISPLAY[rung];
  const bufferedAheadSeconds = useLiveValue(bufferedAhead, Math.round);

  return (
    <section
      aria-label="Stream info"
      className={cn(
        "on-media flex w-80 max-w-full flex-col rounded-card border border-text/12 bg-dark-surface/90 px-3.5 pt-3 pb-3.5 font-sans shadow-overlay backdrop-blur-xl",
        className,
      )}
    >
      <header className="mb-1 flex items-center justify-between gap-3 border-b border-hairline pb-2.5">
        <div className="flex items-center gap-2">
          <h2 className="text-label/label font-semibold text-text">Stream info</h2>
          <span
            role="status"
            aria-label="Playback mode"
            className={cn(
              "inline-flex items-center gap-1.5 text-caption/caption font-medium",
              rungDisplay.text,
            )}
          >
            {rungDisplay.dot === null ? null : (
              <span aria-hidden className={cn("size-1.5 shrink-0 rounded-pill", rungDisplay.dot)} />
            )}
            {rungDisplay.label}
          </span>
        </div>
        <button
          type="button"
          aria-label="Close stream info"
          onClick={onClose}
          className="flex size-6 cursor-pointer items-center justify-center rounded-inner text-text-muted transition-colors hover:bg-text/8 hover:text-text"
        >
          <XIcon className="size-3.5" strokeWidth={1.75} aria-hidden />
        </button>
      </header>
      <dl className="flex flex-col">
        {streamInfoRows(file, stream, bufferedAheadSeconds).map((row) => (
          <div
            key={row.label}
            className="flex items-baseline justify-between gap-3 py-1.5 text-caption/caption"
          >
            <dt className="shrink-0 text-text-muted">{row.label}</dt>
            <dd className="flex min-w-0 flex-col items-end gap-0.5 text-right">
              {row.lines.map((line, index) => (
                <span
                  key={line.key}
                  className={cn(
                    "font-mono text-caption/caption tabular-nums",
                    row.fromFirst === true && index === 0 ? "text-text-muted" : "text-text",
                  )}
                >
                  {line.text}
                </span>
              ))}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
