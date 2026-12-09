import { NotFound } from "@lar-media/contracts/errors";
import {
  type ClientCapabilities,
  type ConnectionFit,
  type NegotiateResponse,
  PlaybackApiError,
  type PlaybackQuality,
  type TranscodeSummary,
} from "@lar-media/contracts/media-playback";
import { StartedPlayback } from "@lar-media/contracts/models/playback";
import { TICKET_PARAM } from "@lar-media/contracts/ticket";
import { Milliseconds } from "@lar-media/contracts/units";
import type { Platform } from "@lar-media/sdk/effect";
import { MediaLabels, Playback, ProtocolError, TranscodeLabels } from "@lar-media/sdk/effect";
import { Brand, Effect, Option, Predicate, Schema } from "effect";

import { LaunchError, PlaybackRefused } from "../cli-errors";
import type { Connection } from "../config";
import { connect } from "../config";
import { runAttached } from "../files";
import {
  booleanFlag,
  type Invocation,
  positionFlag,
  requirePositional,
  stringFlag,
  textOutcome,
  usage,
} from "../invocation";
import { episodeLabel, formatDuration } from "../render";
import type { CoreShortcut } from "./command";
import { coreShortcut } from "./command";

const normalize = (text: string): string =>
  text
    .normalize("NFKD")
    .replaceAll(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replaceAll(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

const squash = (text: string): string => normalize(text).replaceAll(" ", "");

/**
 * The version `choice` names among `versions`, in `movies.titles.versions` order: a position
 * counted from 1, else a version name ignoring case, spaces, and punctuation, exactly or by its
 * start.
 */
export const pickVersion = <Version extends { readonly versionName: string | null }>(
  choice: string,
  versions: ReadonlyArray<Version>,
): Option.Option<Version> => {
  if (/^\d+$/u.test(choice)) return Option.fromNullishOr(versions[Number(choice) - 1]);

  const wanted = squash(choice);
  const named = (version: Version) => squash(version.versionName ?? "");

  if (wanted === "") return Option.none();

  return Option.fromNullishOr(
    versions.find((version) => named(version) === wanted) ??
      versions.find((version) => named(version).startsWith(wanted)),
  );
};

/** The best match for `query`: an exact name, then a name starting with it, then the first result. */
export const bestTitle = <Title extends { readonly name: string }>(
  query: string,
  results: ReadonlyArray<Title>,
): Option.Option<Title> => {
  const wanted = normalize(query);

  return Option.fromNullishOr(
    results.find((title) => normalize(title.name) === wanted) ??
      results.find((title) => normalize(title.name).startsWith(wanted)) ??
      results[0],
  );
};

const CONVEX_ID = /^[a-z0-9]{32}$/u;

/** An ID typed on the command line; the core checks that it names a row of its table. */
const asTitleId = Brand.nominal<Platform.Id<"titles">>();

const asEpisodeId = Brand.nominal<Platform.Id<"episodes">>();

/** What `movies.play.start` takes as a player's capabilities. */
type StartCapabilities = NonNullable<
  Parameters<Platform.Interface["movies"]["play"]["start"]>[0]["capabilities"]
>;

/** A desktop player such as mpv or VLC: it plays every container and codec, direct or HLS. */
const DESKTOP_PLAYER: StartCapabilities & ClientCapabilities = {
  containers: ["mp4", "mov", "mkv", "webm", "avi", "ts", "other"],
  videoCodecs: ["h264", "hevc", "av1", "vp9", "vp8", "mpeg4", "mpeg2video", "vc1"].map((codec) => ({
    codec,
    maxBitDepth: 12,
    dynamicRanges: ["sdr", "hdr10", "hlg", "dolby-vision"],
  })),
  audioCodecs: [
    "aac",
    "ac3",
    "eac3",
    "dts",
    "truehd",
    "flac",
    "opus",
    "mp3",
    "mp2",
    "vorbis",
    "pcm_s16le",
  ].map((codec) => ({ codec, maxChannels: 8 })),
  maxWidth: 7680,
  maxHeight: 4320,
  hls: true,
  mse: false,
};

/** HEVC Main and Main 10 in HDR10 and HLG, as a phone or an HDR television decodes it. */
const HDR_HEVC = {
  codec: "hevc",
  profiles: ["Main", "Main 10"],
  maxBitDepth: 10,
  dynamicRanges: ["hdr10", "hlg"],
} as const;

/** A device on HLS with AAC and AC-3 that plays `videoCodecs`. */
const hlsDevice = (videoCodecs: StartCapabilities["videoCodecs"]): StartCapabilities => ({
  containers: ["mp4"],
  videoCodecs,
  audioCodecs: [
    { codec: "aac", maxChannels: 8 },
    { codec: "ac3", maxChannels: 6 },
  ],
  maxWidth: 3840,
  maxHeight: 2160,
  hls: true,
  mse: false,
});

/**
 * A device `--client` streams as: what it plays, which `movies.play.start` picks a version by, and
 * the HDR formats its screen shows, which only the media server reads.
 */
interface Device {
  readonly plays: StartCapabilities;
  readonly screen: ClientCapabilities["hdrScreen"];
}

/**
 * The devices `--client` streams as, so every case negotiation decides can be driven from a
 * terminal: `desktop`, mpv or VLC (the default); `hdr`, a phone on its HDR screen (H.264 and HEVC
 * Main 10 in HDR10 and HLG, the screen showing both); `sdr`, the same phone on an SDR screen;
 * `hevc-hdr`, a device that plays only HEVC, on an HDR screen; `h264`, a browser that plays H.264
 * alone. A stream that must encode keeps a source's HDR only for `hdr` and `hevc-hdr`.
 */
const CLIENTS = {
  desktop: { plays: DESKTOP_PLAYER, screen: undefined },
  hdr: { plays: hlsDevice([{ codec: "h264", maxLevel: 52 }, HDR_HEVC]), screen: ["hdr10", "hlg"] },
  sdr: { plays: hlsDevice([{ codec: "h264", maxLevel: 52 }, HDR_HEVC]), screen: undefined },
  "hevc-hdr": { plays: hlsDevice([HDR_HEVC]), screen: ["hdr10", "hlg"] },
  h264: { plays: hlsDevice([{ codec: "h264", maxLevel: 51 }]), screen: undefined },
} as const satisfies Record<string, Device>;

type ClientName = keyof typeof CLIENTS;

const isClientName = (name: string): name is ClientName => Object.hasOwn(CLIENTS, name);

/** What `device` negotiates with: what it plays, and its screen. */
const capabilitiesOf = (device: Device): ClientCapabilities => ({
  containers: device.plays.containers,
  videoCodecs: device.plays.videoCodecs,
  audioCodecs: device.plays.audioCodecs,
  maxWidth: device.plays.maxWidth,
  maxHeight: device.plays.maxHeight,
  hls: device.plays.hls,
  mse: device.plays.mse,
  hdrScreen: device.screen,
});

/** A delivered video's dynamic range after its codec, as `HDR10`; nothing for SDR. */
const RANGE_LABELS: ReadonlyMap<string, string> = new Map([
  ["hdr10", " HDR10"],
  ["hlg", " HLG"],
  ["dolby-vision", " Dolby Vision"],
]);

/** The title an ID names, or none when the text is no title ID the person may see. */
const titleById = (connection: Connection, query: string) =>
  CONVEX_ID.test(query)
    ? connection.platform.movies.titles.get({ titleId: asTitleId(query) }).pipe(
        Effect.asSome,
        Effect.catchTags({
          NotFound: () => Effect.succeedNone,
          InvalidArgs: () => Effect.succeedNone,
        }),
      )
    : Effect.succeedNone;

/** The title `query` names by its ID or as the best match of a search, with its details. */
const findTitle = Effect.fn("Stream.findTitle")(function* (connection: Connection, query: string) {
  const byId = yield* titleById(connection, query);

  if (Option.isSome(byId)) return byId.value;

  const results = yield* connection.platform.movies.titles.search({ query, limit: 20 });
  const found = bestTitle(query, results);

  if (Option.isNone(found)) return yield* new NotFound({ message: `Nothing matches "${query}"` });

  return yield* connection.platform.movies.titles.get({ titleId: found.value.id });
});

const decodeStarted = Schema.decodeUnknownEffect(StartedPlayback);

/**
 * Where an HLS stream's video is made, for people: `source: Dolby Vision 8.1`, `stages: Decode ·
 * QSV, Encode · QSV`, then a line per change of the chain with its generation, cause, what it kept
 * off, and its reason.
 */
const transcodeLines = (transcode: TranscodeSummary): ReadonlyArray<string> => [
  ...(transcode.source === undefined
    ? []
    : [
        `source: ${TranscodeLabels.sourceLabel(transcode.source)}${
          transcode.readAs === undefined
            ? ""
            : `, read as ${TranscodeLabels.sourceLabel(transcode.readAs)}`
        }`,
      ]),
  ...(transcode.stages.length === 0
    ? []
    : [`stages: ${transcode.stages.map(TranscodeLabels.stageLabel).join(", ")}`]),
  ...transcode.changes.map((change) =>
    [
      `changed: generation ${String(change.generation)}`,
      TranscodeLabels.causeLabel(change.cause),
      ...(change.excluded.length === 0 ? [] : [`off ${change.excluded.join(", ")}`]),
      TranscodeLabels.reasonLabel(change.reason),
    ].join(" · "),
  ),
];

/**
 * The file's subtitle tracks for people, the one drawn into the video marked: `subtitles: e2 ass
 * eng (burned in), e3 hdmv_pgs_subtitle eng`; nothing for a file without any.
 */
const subtitleLine = (
  subtitles: ReadonlyArray<{
    readonly id: string;
    readonly codec: string;
    readonly language?: string | undefined;
  }>,
  burned: string | undefined,
): ReadonlyArray<string> =>
  subtitles.length === 0
    ? []
    : [
        `subtitles: ${subtitles
          .map((track) =>
            [
              track.id,
              track.codec,
              ...(track.language === undefined ? [] : [track.language]),
              ...(track.id === burned ? ["(burned in)"] : []),
            ].join(" "),
          )
          .join(", ")}`,
      ];

/** `bitsPerSecond` in megabits a second for people, such as `7.8 Mb/s`. */
const megabits = (bitsPerSecond: number): string =>
  `${(bitsPerSecond / 1_000_000).toFixed(1)} Mb/s`;

/**
 * How a stream on Auto fits the connection, for people: `connection: within 7.8 Mb/s, estimated
 * 11.2 Mb/s`, or that nothing is learned yet; nothing for a stream not on Auto.
 */
const connectionLine = (fit: ConnectionFit | undefined): ReadonlyArray<string> => {
  if (fit === undefined) return [];

  const parts = [
    fit.limit === undefined
      ? "nothing learned, the best the client plays"
      : `within ${megabits(fit.limit)}`,
    ...(fit.estimate === undefined ? [] : [`estimated ${megabits(fit.estimate)}`]),
  ];

  return [`connection: ${parts.join(", ")}`];
};

/** How a negotiated stream delivers the file, for people: `remux, HEVC HDR10, from 0:00`. */
const deliveryLabel = (playback: NegotiateResponse): string =>
  `${playback.mode}, ${MediaLabels.codecLabel(playback.video.codec)}${RANGE_LABELS.get(playback.video.dynamicRange) ?? ""}, from ${formatDuration(playback.startSeconds * 1000)}`;

/** What a negotiated stream says for people after its first line, its URL last. */
const streamLines = (playback: NegotiateResponse): ReadonlyArray<string> => [
  ...(playback.transcode === undefined ? [] : transcodeLines(playback.transcode)),
  ...connectionLine(playback.connection),
  ...subtitleLine(playback.subtitles, playback.burnedInSubtitle),
  playback.url,
];

/** What `stream`'s JSON says of a negotiated stream, besides the title it plays. */
const streamJson = (playback: NegotiateResponse) => ({
  mode: playback.mode,
  url: playback.url,
  streamId: playback.streamId ?? null,
  startSeconds: playback.startSeconds,
  durationSeconds: playback.durationSeconds,
  expiresAt: playback.expiresAt,
  video: playback.video,
  transcode: playback.transcode ?? null,
  connection:
    playback.connection === undefined
      ? null
      : {
          limit: playback.connection.limit ?? null,
          estimate: playback.connection.estimate ?? null,
        },
  subtitles: playback.subtitles.map((track) => ({
    id: track.id,
    codec: track.codec,
    kind: track.kind,
    language: track.language ?? null,
    title: track.title ?? null,
  })),
  burnedInSubtitle: playback.burnedInSubtitle ?? null,
});

const isPlaybackApiError = Schema.is(PlaybackApiError);

/** Negotiates as `Playback.negotiate` does, a refusal failing as `PlaybackRefused` with its advice. */
const negotiateOrRefuse = (...args: Parameters<typeof Playback.negotiate>) =>
  Playback.negotiate(...args).pipe(
    Effect.catchIf(isPlaybackApiError, (error) =>
      Effect.fail(new PlaybackRefused({ error, recovery: Playback.recoveryFor(error) })),
    ),
  );

/**
 * The media service's base URL and the ticket of the stream at `url`, as `stream` printed it:
 * everything before `/media/`, and the ticket in its `ticket` parameter.
 */
const streamAt = (invocation: Invocation, url: string) => {
  const parsed = URL.canParse(url) ? new URL(url) : null;
  const media = parsed?.pathname.indexOf("/media/") ?? -1;
  const token = parsed?.searchParams.get(TICKET_PARAM) ?? null;

  return parsed === null || media < 0 || token === null
    ? Effect.fail(usage(invocation, "--stalled expects a stream URL `lar movies stream` printed"))
    : Effect.succeed({ mediaBaseUrl: `${parsed.origin}${parsed.pathname.slice(0, media)}`, token });
};

const stream = coreShortcut("movies", "stream", {
  does: "adds",
  usage:
    "<title> [--episode-id <id>] [--version <name|number>] [--from <seconds>] [--max-height <lines>] [--burn-subtitle <track>] [--client <desktop|hdr|sdr|hevc-hdr|h264>] [--auto] [--open] | --stalled <url> [--from <seconds>] [--max-height <lines>] [--burn-subtitle <track>] [--client <desktop|hdr|sdr|hevc-hdr|h264>]",
  summary:
    "Start a title by its ID or the best name match (a show resumes its next episode) and print the stream URL for mpv or VLC; --version picks a file by its name or its number in `lar movies titles versions` (default: the one you last played, else the best quality); --max-height caps the picture, such as 720 on a slow link (a taller source is transcoded down); --burn-subtitle draws a subtitle track into the video by the ID the output's `subtitles:` line lists, such as e3, styled ASS and picture subtitles included (the stream then transcodes); --client streams as another device: hdr (a phone on an HDR screen), sdr (the same on an SDR screen), hevc-hdr (plays only HEVC, on an HDR screen), or h264 (a browser), where a stream that must encode keeps the source's HDR only for hdr and hevc-hdr; --auto streams as a player on Auto, which the server fits to what the playback session has learned of its connection, printing the fit on a `connection:` line; --stalled <url> takes a stream URL this command printed in place of a title and asks again in its playback session as a player on Auto that stood still on it, whether or not that stream began with --auto: the server lowers the session's limit unless the stall was its own (its encoder ran late) and answers within the limit, and the stream it replaces stops; a cap is not carried over from the first stream, so repeat --max-height, --client, and --burn-subtitle with --stalled; --open launches mpv",
  options: {
    auto: { type: "boolean" },
    "burn-subtitle": { type: "string" },
    client: { type: "string" },
    "episode-id": { type: "string" },
    from: { type: "string" },
    "max-height": { type: "string" },
    open: { type: "boolean" },
    stalled: { type: "string" },
    version: { type: "string" },
  },
  positionals: true,
  run: (invocation) =>
    Effect.gen(function* () {
      const from = yield* positionFlag(invocation, "from");
      const rawVersion = invocation.tokens.values["version"];

      const versionChoice = Predicate.isString(rawVersion)
        ? Option.some(rawVersion.trim())
        : Option.none();

      if (Option.contains(versionChoice, "")) {
        return yield* usage(
          invocation,
          "--version expects a version name or its number, such as 2",
        );
      }

      const maxHeight = Option.map(stringFlag(invocation.tokens, "max-height"), Number);

      const rawSubtitle = invocation.tokens.values["burn-subtitle"];

      const burnSubtitle = Predicate.isString(rawSubtitle)
        ? Option.some(rawSubtitle.trim())
        : Option.none();

      if (Option.contains(burnSubtitle, "")) {
        return yield* usage(
          invocation,
          "--burn-subtitle expects a subtitle track's ID from the `subtitles:` line, such as e3",
        );
      }

      const clientName = Option.getOrElse(stringFlag(invocation.tokens, "client"), () => "desktop");

      if (!isClientName(clientName)) {
        return yield* usage(invocation, "--client expects desktop, hdr, sdr, hevc-hdr, or h264");
      }

      const device: Device = CLIENTS[clientName];

      if (
        Option.isSome(maxHeight) &&
        !(Number.isInteger(maxHeight.value) && maxHeight.value >= 144 && maxHeight.value <= 4320)
      ) {
        return yield* usage(invocation, "--max-height expects lines from 144 to 4320, such as 720");
      }

      const quality = Option.map(maxHeight, (height): PlaybackQuality => ({ maxHeight: height }));

      const stalled = stringFlag(invocation.tokens, "stalled");

      if (Option.isSome(stalled)) {
        const renegotiated = yield* negotiateOrRefuse(
          yield* streamAt(invocation, stalled.value),
          capabilitiesOf(device),
          Option.getOrElse(from, () => Milliseconds.make(0)),
          Option.none(),
          { quality, burnInSubtitle: burnSubtitle, connection: Option.some({ stalled: true }) },
        );

        return textOutcome(
          streamJson(renegotiated),
          [`(${deliveryLabel(renegotiated)})`, ...streamLines(renegotiated)].join("\n"),
        );
      }

      const query = yield* requirePositional(invocation, "a title name or ID");
      const connection = yield* connect(invocation.target, "required");
      const { platform } = connection;
      const title = yield* connection.signedIn(findTitle(connection, query));

      const flagEpisode = Option.map(stringFlag(invocation.tokens, "episode-id"), (id) =>
        asEpisodeId(id),
      );

      const episodeId =
        title.kind === "movie" || Option.isSome(flagEpisode)
          ? flagEpisode
          : title.nextEpisode === null
            ? yield* new NotFound({
                message: `${title.name} has no episodes to play`,
              })
            : Option.some(title.nextEpisode.id);

      const fileId = yield* Option.match(versionChoice, {
        onNone: () => Effect.succeedNone,
        onSome: (choice) =>
          Effect.gen(function* () {
            const versions = yield* connection.signedIn(
              platform.movies.titles.versions({
                titleId: title.id,
                ...Option.match(episodeId, {
                  onNone: () => ({}),
                  onSome: (id) => ({ episodeId: id }),
                }),
              }),
            );

            const picked = pickVersion(choice, versions);

            if (Option.isNone(picked)) {
              const listed = versions
                .map(
                  (version, index) => `${String(index + 1)}. ${version.versionName ?? "unnamed"}`,
                )
                .join(", ");

              return yield* new NotFound({
                message: `${title.name} has no version "${choice}"; it has ${listed === "" ? "none on disk" : listed}`,
              });
            }

            return Option.some(picked.value.id);
          }),
      });

      const start = yield* connection.signedIn(
        platform.movies.play.start({
          titleId: title.id,
          ...Option.match(episodeId, { onNone: () => ({}), onSome: (id) => ({ episodeId: id }) }),
          ...Option.match(fileId, { onNone: () => ({}), onSome: (id) => ({ fileId: id }) }),
          capabilities: device.plays,
        }),
      );

      const started = yield* decodeStarted({
        sessionId: start.playbackId,
        titleId: start.titleId,
        episodeId: start.episodeId,
        episode: start.episode,
        file: { ...start.file, missing: false },
        token: start.ticket,
        tokenExpiresAt: start.expiresAt,
        mediaBaseUrl: connection.mediaUrl,
        resumePositionMs: start.resumePositionMs,
      }).pipe(
        Effect.mapError(
          (cause) =>
            new ProtocolError({
              operation: "movies.play.start",
              message:
                "Protocol error in movies.play.start: the start does not describe a playable file",
              cause,
            }),
        ),
      );

      const playback = yield* negotiateOrRefuse(
        started,
        capabilitiesOf(device),
        Option.getOrElse(from, () => started.resumePositionMs),
        Option.none(),
        {
          quality,
          burnInSubtitle: burnSubtitle,
          connection: booleanFlag(invocation.tokens, "auto")
            ? Option.some({ stalled: false })
            : Option.none(),
        },
      );

      const episode = Option.fromNullishOr(started.episode).pipe(Option.map(episodeLabel));

      const json = {
        sessionId: start.playbackId,
        title: title.name,
        titleId: title.id,
        episode: Option.getOrNull(episode),
        fileId: started.file.id,
        version: started.file.versionName,
        ...streamJson(playback),
      };

      if (booleanFlag(invocation.tokens, "open")) {
        const args = [
          `--start=${String(playback.startSeconds)}`,
          `--force-media-title=${title.name}`,
          playback.url,
        ];

        yield* Effect.tryPromise({
          try: () => runAttached("mpv", args),
          catch: (cause) =>
            new LaunchError({
              program: "mpv",
              message: "Could not start mpv; install it or play the printed URL in another player",
              cause,
            }),
        });
      }

      return textOutcome(
        json,
        [
          `${title.name}${Option.match(episode, { onNone: () => "", onSome: (label) => ` ${label}` })}${started.file.versionName === null ? "" : ` · ${started.file.versionName}`} (${deliveryLabel(playback)})`,
          ...streamLines(playback),
        ].join("\n"),
      );
    }),
});

/** The hand-written commands of the `movies` group. */
export const moviesCommands: ReadonlyArray<CoreShortcut> = [stream];
