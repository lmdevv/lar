/**
 * The one command list: every core command the generator wrote, then every media command
 * `@lar-media/contracts` declares. `lar call` runs any of them by name, `lar commands` lists them,
 * and each is one agent tool.
 */
import { listedMediaCommands } from "@lar-media/contracts/media-commands";

import type { Command } from "./command";
import { mediaCommand } from "./command";
import { coreCommands } from "./generated/commands";

/** Every command of the one list: the core's by name, then the media service's in the order declared. */
export const commands: ReadonlyArray<Command> = [
  ...Object.values(coreCommands),
  ...listedMediaCommands.map(mediaCommand),
];
