/**
 * `lar commands` lists the generated core commands and the media commands this build supports.
 * `lar call` runs them by name.
 */
import { listedMediaCommands } from "@lar-media/contracts/media-commands";

import type { Command } from "./command";
import { mediaCommand } from "./command";
import { coreCommands } from "./generated/commands";

/** Preview and save both need the core's station creation mutation in this build. */
export const canCreateRadioStation = Object.hasOwn(coreCommands, "music.radio.create");

export const availableMediaCommands = listedMediaCommands.filter(
  ({ mediaName }) =>
    canCreateRadioStation ||
    (mediaName !== "radioDirectory.preview" && mediaName !== "radioDirectory.save"),
);

/** Every command of the one list: the core's by name, then the media service's in the order declared. */
export const commands: ReadonlyArray<Command> = [
  ...Object.values(coreCommands),
  ...availableMediaCommands.map(mediaCommand),
];
