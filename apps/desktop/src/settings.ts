import { join } from "node:path";

import { Option, Schema } from "effect";

import { readTextFile, replaceFile } from "./files";
import { ServerOrigin } from "./server-address";
import type { WindowState } from "./window-state";

/** What an app keeps between launches, in `settings.json` in its folder of saved data. */
export interface Settings {
  /** The Lar server the app loads, or null before the first connect. */
  readonly server: ServerOrigin | null;
  /** Where the window was when it last closed, or null before it first closed. */
  readonly window: WindowState | null;
}

/** The settings of an app that has never connected. */
export const DEFAULT_SETTINGS: Settings = { server: null, window: null };

const FILE_NAME = "settings.json";

const Length = Schema.Int.check(Schema.isGreaterThan(0));

const decodeServer = Schema.decodeUnknownOption(ServerOrigin);

const decodeWindow = Schema.decodeUnknownOption(
  Schema.Struct({
    bounds: Schema.Struct({ x: Schema.Int, y: Schema.Int, width: Length, height: Length }),
    maximized: Schema.Boolean,
  }),
);

/** The file's fields, each read on its own so one bad field keeps the others. */
const decodeFile = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      server: Schema.optionalKey(Schema.Unknown),
      window: Schema.optionalKey(Schema.Unknown),
    }),
  ),
);

/**
 * Reads the settings file's text. A file that is not JSON reads as the defaults, and a field that
 * is missing or holds anything else reads as null, so a damaged file never stops the app.
 */
export const parseSettings = (text: string): Settings =>
  Option.match(decodeFile(text), {
    onNone: () => DEFAULT_SETTINGS,
    onSome: (file) => ({
      server: Option.getOrNull(decodeServer(file.server)),
      window: Option.getOrNull(decodeWindow(file.window)),
    }),
  });

/** The settings file's text for `settings`, which {@link parseSettings} reads back. */
export const formatSettings = (settings: Settings): string =>
  `${JSON.stringify(settings, null, 2)}\n`;

/** Reads the settings in `directory`; the defaults when it has none yet or they can't be read. */
export const readSettings = (directory: string): Settings =>
  parseSettings(readTextFile(join(directory, FILE_NAME)) ?? "");

/** Saving the settings failed, such as on a full or read-only disk; the old file is unchanged. */
export class SettingsNotSaved extends Error {
  readonly file: string;

  constructor(file: string, cause: unknown) {
    super(`Settings not saved to ${file}`, { cause });
    this.file = file;
  }
}

/**
 * Writes `settings` to `directory`, replacing the old file whole.
 *
 * @returns The failure when the settings could not be saved, or none.
 */
export const saveSettings = (
  directory: string,
  settings: Settings,
): Option.Option<SettingsNotSaved> => {
  const file = join(directory, FILE_NAME);

  try {
    replaceFile(file, formatSettings(settings));

    return Option.none();
  } catch (error) {
    return Option.some(new SettingsNotSaved(file, error));
  }
};
