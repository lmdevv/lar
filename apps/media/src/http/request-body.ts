/**
 * A request's body as it arrives, for a route that answers before all of it has. Effect's own stream
 * of a body destroys the request when it ends early, and the connection with it, so the answer would
 * never go out.
 */
import type { IncomingMessage } from "node:http";

import { Effect, Schema, Stream } from "effect";

/** The connection closed before the whole body came. */
export class BodyCutOff extends Schema.TaggedError<BodyCutOff, { readonly brand: unique symbol }>()(
  "BodyCutOff",
  {},
) {}

/** A request that fails while nothing reads it has nobody to tell. */
const unheard = () => undefined;

/** What a request has of its body now: some of it, its end, or nothing yet. */
const read = (incoming: IncomingMessage): Effect.Effect<Uint8Array | "end", BodyCutOff> | null => {
  const part: unknown = incoming.read();

  if (part instanceof Uint8Array) return Effect.succeed(part);

  if (incoming.readableEnded) return Effect.succeed("end");

  return incoming.destroyed ? Effect.fail(new BodyCutOff()) : null;
};

const next = (incoming: IncomingMessage) =>
  Effect.callback<Uint8Array | "end", BodyCutOff>((resume) => {
    const settle = (found: ReturnType<typeof read>) => {
      if (found === null) return;

      stop();
      resume(found);
    };

    const look = () => {
      settle(read(incoming));
    };

    const fail = () => {
      settle(Effect.fail(new BodyCutOff()));
    };

    const stop = () => {
      incoming.off("readable", look).off("end", look).off("close", look).off("error", fail);
    };

    incoming.on("readable", look).on("end", look).on("close", look).on("error", fail);
    look();

    return Effect.sync(stop);
  });

/** The body of a request, part by part, each read once the last was taken. */
export const arriving = (incoming: IncomingMessage): Stream.Stream<Uint8Array, BodyCutOff> =>
  Stream.suspend(() => {
    incoming.on("error", unheard);

    return Stream.unfold(null, () =>
      Effect.map(next(incoming), (part) => (part === "end" ? undefined : ([part, null] as const))),
    );
  });
