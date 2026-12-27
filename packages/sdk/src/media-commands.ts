import type { ArgsSchema, MediaCommand, WireSchema } from "@lar-media/contracts/command";
import { mediaCommands } from "@lar-media/contracts/media-commands";
import type {
  MediaCommandArgs,
  MediaCommandName,
  MediaCommandResult,
} from "@lar-media/contracts/media-commands";
import { Effect, Option } from "effect";

import { encodeArgs } from "./calls";
import { baseUrl, requestJson } from "./media-http";
import { withBearer } from "./media-server";
import type { MediaServerOptions } from "./media-server";

const callMedia = <Command extends MediaCommand<ArgsSchema, WireSchema>>(
  options: MediaServerOptions,
  name: string,
  command: Command,
  args: Command["args"]["Type"],
): Promise<Command["result"]["Type"]> => {
  const answer = withBearer(options, (bearer) =>
    Effect.gen(function* () {
      const wire = yield* encodeArgs(name, command.args, args);

      return yield* requestJson(
        {
          operation: name,
          url: `${baseUrl(options.url)}${command.route.path}`,
          method: command.route.method,
          body: Option.some(wire),
          bearer,
        },
        command.result,
      );
    }),
  );

  const changes = command.does !== "reads" && command.background !== true;

  return changes && "session" in options && options.session.trackChange !== undefined
    ? options.session.trackChange(answer)
    : answer;
};

/** Runs the media command `name` with `args`, as `MediaServer.run` does. */
export const runMediaCommand = <Name extends MediaCommandName>(
  options: MediaServerOptions,
  name: Name,
  args: MediaCommandArgs<Name>,
): Promise<MediaCommandResult<Name>> => callMedia(options, name, mediaCommands[name], args);
