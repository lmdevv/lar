/**
 * The media service's own commands, served over HTTP beside the core's Convex functions: each
 * names its route, what it can do, who may call it, and its argument and result schemas. The
 * server registers a handler per command, the SDK and CLI call them by name, and the command
 * generator lists them in the skill reference.
 */
import { Record, Schema } from "effect";

import { ARTIST_ARTWORK_MAX_BYTES } from "./artist-artwork";
import type { AnyCommand, Does, SecretForm } from "./command";
import type { ToolReach } from "./command-access";
import {
  CoreRecordId,
  DeviceDiagnostics,
  DiagnosedSession,
  LogFilter,
  PlaybackDiagnostics,
  RetainedLog,
} from "./diagnostics";
import { ArtistId, BackupId, MediaFileId, PlaybackSessionId, TitleId } from "./ids";
import {
  LibraryRoot,
  MetadataCandidate,
  SavedSubtitle,
  ServerFolders,
  SubtitleMatch,
} from "./models/catalog";
import { Ok } from "./models/common";
import {
  ImportConnectResult,
  ImportDryRunResult,
  ImportPlanArgs,
  ImportStartResult,
  MigrationConnectArgs,
} from "./models/migration";
import { ArtistArtworkSlot } from "./models/music";
import { DirectoryEntry, DirectoryFacets, DirectorySearch } from "./models/radio-directory";
import { TimingOffsetMs, TimingRateScale } from "./models/timing";
import { CORE_SCOPE, type CommandAccess } from "./scopes";
import { EpochMillis } from "./units";

const subtitleSearch = {
  fileId: MediaFileId,
  language: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-z]{2,3}(-[a-z]{2})?$/u))),
};

const directoryId = Schema.Struct({ stationuuid: DirectoryEntry.fields.stationuuid });

const stationCreated = Schema.Struct({ stationId: Schema.NonEmptyString });

/** The longest `imageBase64`: the largest image in base64, with room for a data URL's prefix. */
export const ARTIST_ARTWORK_BASE64_MAX = Math.ceil(ARTIST_ARTWORK_MAX_BYTES / 3) * 4 + 64;

/** Every media command by name. */
export const mediaCommands = {
  "artistArtwork.upload": {
    summary:
      "Upload a JPEG, PNG, or WebP portrait or cover banner override for an artist in a music library you manage",
    group: "artistArtwork",
    does: "edits",
    scope: "music:edit",
    tool: "household",
    files: { imageBase64: "image" },
    args: Schema.Struct({
      artistId: ArtistId,
      slot: ArtistArtworkSlot,
      imageBase64: Schema.String.check(
        Schema.isMinLength(1),
        Schema.isMaxLength(ARTIST_ARTWORK_BASE64_MAX, {
          message: "The image must be 12 MiB or smaller",
        }),
      ),
    }),
    result: Schema.Struct({ artHash: Schema.String, slot: ArtistArtworkSlot }),
    route: { method: "POST", path: "/api/music/artists/artwork" },
  },
  "radioDirectory.artwork": {
    summary: "Get a Radio Browser station logo as an embedded image or null if unavailable",
    group: "radioDirectory",
    does: "reads",
    scope: "music:read",
    tool: "household",
    args: directoryId,
    result: Schema.NullOr(
      Schema.String.check(
        Schema.isMaxLength(256 * 1024),
        Schema.isPattern(
          /^data:image\/(?:png;base64,iVBORw0KGgo|jpeg;base64,\/9j\/)[A-Za-z0-9+/]+={0,2}$/u,
        ),
      ),
    ),
    route: { method: "POST", path: "/api/radio/directory/artwork" },
  },
  "radioDirectory.search": {
    summary: "Find working internet radio stations by name and filters",
    group: "radioDirectory",
    does: "reads",
    scope: "music:read",
    tool: "household",
    args: DirectorySearch,
    result: Schema.Array(DirectoryEntry),
    route: { method: "POST", path: "/api/radio/directory/search" },
  },
  "radioDirectory.facets": {
    summary: "Count stations by country, language, genre, tag, codec, or bitrate in kbps",
    group: "radioDirectory",
    does: "reads",
    scope: "music:read",
    tool: "household",
    args: DirectoryFacets,
    result: Schema.Array(Schema.Struct({ value: Schema.String, count: Schema.Int })),
    route: { method: "POST", path: "/api/radio/directory/facets" },
  },
  "radioDirectory.resolve": {
    summary: "Look up a working Radio Browser station by its UUID",
    group: "radioDirectory",
    does: "reads",
    scope: "music:read",
    tool: "household",
    args: directoryId,
    result: DirectoryEntry,
    route: { method: "POST", path: "/api/radio/directory/resolve" },
  },
  "radioDirectory.preview": {
    summary:
      "Create a private ten-minute station for music.radio.play (requires music.radio.create)",
    group: "radioDirectory",
    does: "adds",
    scope: "music:edit",
    tool: "household",
    args: directoryId,
    result: stationCreated,
    route: { method: "POST", path: "/api/radio/directory/preview" },
  },
  "radioDirectory.save": {
    summary:
      "Save a Radio Browser station privately or share it with the household (requires music.radio.create)",
    group: "radioDirectory",
    does: "adds",
    scope: "music:edit",
    tool: "household",
    args: Schema.Struct({ ...directoryId.fields, shared: Schema.optionalKey(Schema.Boolean) }),
    result: stationCreated,
    route: { method: "POST", path: "/api/radio/directory/save" },
  },
  "libraries.folders": {
    summary: "List the media host's folders inside its approved library roots",
    group: "libraries",
    does: "reads",
    scope: "admin",
    args: Schema.Struct({
      /** The folder to list; omit for the approved roots themselves. */
      path: Schema.optionalKey(LibraryRoot),
    }),
    result: ServerFolders,
    route: { method: "POST", path: "/api/libraries/folders" },
  },
  "subtitles.search": {
    summary: "Find OpenSubtitles tracks for a movie or episode file, optionally by language code",
    group: "subtitles",
    does: "reads",
    scope: "manage",
    args: Schema.Struct({
      ...subtitleSearch,
    }),
    result: Schema.Array(SubtitleMatch),
    route: { method: "POST", path: "/api/subtitles/search" },
  },
  "subtitles.download": {
    summary: "Download an OpenSubtitles match for this edition and return its track",
    group: "subtitles",
    does: "adds",
    scope: "manage",
    args: Schema.Struct({
      ...subtitleSearch,
      providerId: SubtitleMatch.fields.providerId,
    }),
    result: SavedSubtitle,
    route: { method: "POST", path: "/api/subtitles/download" },
  },
  "subtitles.remove": {
    summary: "Delete one downloaded subtitle from this edition",
    group: "subtitles",
    does: "deletes",
    scope: "manage",
    args: Schema.Struct({ fileId: MediaFileId, id: SavedSubtitle.fields.id }),
    result: Ok,
    route: { method: "POST", path: "/api/subtitles/remove" },
  },
  "subtitles.setTiming": {
    summary:
      "Set, reset, or automatically estimate a non-destructive timing transform for a downloaded subtitle track",
    group: "subtitles",
    does: "edits",
    scope: "manage",
    args: Schema.Struct({
      fileId: MediaFileId,
      id: SavedSubtitle.fields.id,
      /** Manual offset in milliseconds (-120000 to 120000). */
      offsetMs: Schema.optionalKey(TimingOffsetMs),
      /** Optional playback rate multiplier (0.9 to 1.1); defaults to 1. */
      rateScale: Schema.optionalKey(TimingRateScale),
      /** Clear any saved timing transform and restore the original timestamps. */
      reset: Schema.optionalKey(Schema.Boolean),
      /** Run the built-in estimator against embedded subtitles or audio speech intervals. */
      auto: Schema.optionalKey(Schema.Boolean),
    }),
    result: SavedSubtitle,
    route: { method: "POST", path: "/api/subtitles/timing" },
  },
  "metadata.searchCandidates": {
    summary: "Search the metadata provider for matches for a title",
    group: "metadata",
    does: "reads",
    scope: "manage",
    args: Schema.Struct({
      titleId: TitleId,
      query: Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
      year: Schema.optionalKey(Schema.Int),
    }),
    result: Schema.Array(MetadataCandidate),
    route: { method: "POST", path: "/api/metadata/candidates" },
  },
  "backups.restore": {
    summary:
      "Restore the database from a backup; every session signs in again and agents from the internet go off",
    group: "backups",
    does: "deletes",
    scope: "admin",
    tool: "household",
    args: Schema.Struct({ backupId: BackupId }),
    result: Ok,
    route: { method: "POST", path: "/api/backups/restore" },
  },
  /*
   * The Jellyfin and Plex importer on the core (ADR 0012): the server connects to the source,
   * previews the import, and starts it as the signed-in admin. Runs are read with the core's
   * `movies.imports.list` and `movies.imports.get`. The server fetches whatever address it is
   * given, so none of the three is a tool for a key used from the internet.
   */
  "imports.connect": {
    summary: "Connect to a Jellyfin or Plex server to import from",
    group: "migration",
    does: "adds",
    scope: "admin",
    tool: "household",
    secrets: { credentials: "json" },
    args: MigrationConnectArgs,
    result: ImportConnectResult,
    route: { method: "POST", path: "/api/imports/connect" },
  },
  "imports.preview": {
    summary:
      "Preview what an import would bring in and keep it as the plan imports.start runs for the same user mappings; nothing is imported yet",
    group: "migration",
    does: "adds",
    scope: "admin",
    tool: "household",
    args: ImportPlanArgs,
    result: ImportDryRunResult,
    route: { method: "POST", path: "/api/imports/preview" },
  },
  "imports.start": {
    summary: "Import libraries, watch history, favorites, collections, and metadata overrides",
    group: "migration",
    does: "edits",
    scope: "admin",
    tool: "household",
    args: ImportPlanArgs,
    result: ImportStartResult,
    route: { method: "POST", path: "/api/imports/start" },
  },
  "diagnostics.playback": {
    summary:
      "Build the timeline of a playback session from the retained logs: a movie's streams, slow and failed segments, stalls, player errors, and recoveries, or a song's start by its playbackId, joined across the playbacks it went on with",
    group: "diagnostics",
    does: "reads",
    scope: "read",
    args: Schema.Struct({ sessionId: PlaybackSessionId }),
    result: PlaybackDiagnostics,
    route: { method: "POST", path: "/api/diagnostics/playback" },
  },
  "diagnostics.sessions": {
    summary: "List playback sessions the retained logs mention, newest first",
    group: "diagnostics",
    does: "reads",
    scope: "read",
    args: Schema.Struct({
      /** Sessions seen at or after this instant; the last day when omitted. */
      since: Schema.optionalKey(EpochMillis),
    }),
    result: Schema.Array(DiagnosedSession),
    route: { method: "POST", path: "/api/diagnostics/sessions" },
  },
  "diagnostics.device": {
    summary:
      "Read your own devices' Connect and Jam decisions from the retained logs, oldest first: what a device did with each remote request and how late it was, its tab lead and offline queue, moves that got no answer, how it followed a Jam and the drift it corrected, and lock-screen presses it ignored",
    group: "diagnostics",
    does: "reads",
    scope: "read",
    args: Schema.Struct({
      /** One device's decisions; every device of yours when omitted. */
      deviceId: Schema.optionalKey(CoreRecordId),
      /** Decisions at or after this instant; the last day when omitted. */
      since: Schema.optionalKey(EpochMillis),
      /** Decisions before this instant. */
      until: Schema.optionalKey(EpochMillis),
    }),
    result: DeviceDiagnostics,
    route: { method: "POST", path: "/api/diagnostics/device" },
  },
  /*
   * `POST /api/logs` streams the same records as NDJSON and follows the log on request, which one
   * answer cannot; `lar logs --follow` reads it.
   */
  "diagnostics.logs": {
    summary:
      "Read the media service's retained log, oldest first: the last records that match every filter given",
    group: "diagnostics",
    does: "reads",
    scope: "admin",
    args: LogFilter,
    result: RetainedLog,
    route: { method: "POST", path: "/api/diagnostics/logs" },
  },
} satisfies { readonly [name: string]: AnyCommand };

/** A media command name such as `backups.restore`. */
export type MediaCommandName = keyof typeof mediaCommands;

/** A secret argument as the one command list shows it: where the CLI reads it, and how. */
export interface ListedSecret {
  readonly field: string;
  /** `LAR_ARG_` and the field in upper snake case: `credentials` is `LAR_ARG_CREDENTIALS`. */
  readonly variable: string;
  /** It may also come piped on stdin: it is the command's only secret. */
  readonly stdin?: true;
  /** Its value is one JSON value, which the CLI parses before it decodes the arguments. */
  readonly json?: true;
}

/** An argument that carries a file's bytes, and the CLI flag that takes the file's path. */
export interface ListedFile {
  readonly field: string;
  readonly flag: string;
}

const listedFiles = (files: { readonly [field: string]: string } = {}): ReadonlyArray<ListedFile> =>
  Object.entries(files).map(([field, flag]) => ({ field, flag }));

const listedSecrets = (
  secrets: { readonly [field: string]: SecretForm } = {},
): ReadonlyArray<ListedSecret> => {
  const fields = Object.entries(secrets);

  return fields.map(([field, form]) =>
    Object.assign(
      {
        field,
        variable: `LAR_ARG_${field.replaceAll(/[A-Z]/gu, (upper) => `_${upper}`).toUpperCase()}`,
      },
      fields.length === 1 ? ({ stdin: true } as const) : undefined,
      form === "json" ? ({ json: true } as const) : undefined,
    ),
  );
};

/**
 * A media command as the one command list shows it beside the core's, for `lar commands`,
 * `lar call`, and the skill reference: named `media.` and its name here, run once as an action is,
 * needing the core scope its access level maps to (`CORE_SCOPE`), and taking API keys, since the
 * media service accepts every session the core accepts.
 */
export interface ListedMediaCommand {
  /** Such as `media.backups.restore`. */
  readonly name: `media.${MediaCommandName}`;
  readonly mediaName: MediaCommandName;
  readonly kind: "action";
  readonly does: Does;
  readonly scope: (typeof CORE_SCOPE)[CommandAccess];
  readonly refusesKeys: false;
  /** Where an agent may run it as a tool, as the command declares. */
  readonly tool: ToolReach;
  readonly summary: string;
  readonly secrets: ReadonlyArray<ListedSecret>;
  readonly files: ReadonlyArray<ListedFile>;
  readonly command: AnyCommand;
}

/** Every media command as the one command list shows it, in the order declared. */
export const listedMediaCommands: ReadonlyArray<ListedMediaCommand> = Record.collect(
  mediaCommands,
  (mediaName, declared): ListedMediaCommand => {
    const command: AnyCommand = declared;

    return {
      name: `media.${mediaName}`,
      mediaName,
      kind: "action",
      does: command.does,
      scope: CORE_SCOPE[command.scope],
      refusesKeys: false,
      tool: command.tool ?? "anywhere",
      summary: command.summary,
      secrets: listedSecrets(command.secrets),
      files: listedFiles(command.files),
      command,
    };
  },
);

/** Decoded arguments of a media command. */
export type MediaCommandArgs<Name extends MediaCommandName> =
  (typeof mediaCommands)[Name]["args"]["Type"];

/** Decoded result of a media command. */
export type MediaCommandResult<Name extends MediaCommandName> =
  (typeof mediaCommands)[Name]["result"]["Type"];
