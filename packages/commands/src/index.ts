import type { Command } from "./command.ts";
import { core } from "./core.ts";
import { movies } from "./movies.ts";
import { music } from "./music.ts";
import { photos } from "./photos.ts";

/** Every command in every domain. */
export const commands = [...core, ...movies, ...music, ...photos] satisfies ReadonlyArray<Command>;
