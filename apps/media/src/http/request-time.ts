/**
 * How long a request may take to arrive. Node has one such limit for a whole server, and a photo
 * upload of any size may take as long as its line needs while it moves (ADR 0032). So the server runs
 * without Node's, and each request has its own here, which the one route that watches its body itself
 * lifts.
 */
import type { IncomingMessage, Server } from "node:http";

import { Duration } from "effect";

/** How long a request's body may take to arrive, which is Node's own default. */
const BODY_WITHIN = Duration.minutes(5);

const limits = new WeakMap<IncomingMessage, NodeJS.Timeout>();

const hasBody = ({ headers }: IncomingMessage): boolean =>
  headers["transfer-encoding"] !== undefined || Number(headers["content-length"] ?? "0") > 0;

/** How long a client has to read that its request was too late before the connection is gone. */
const HEARD_WITHIN = Duration.seconds(1);

/** The bytes Node itself answers a request that did not arrive in time. */
const TOO_LATE = "HTTP/1.1 408 Request Timeout\r\nConnection: close\r\n\r\n";

/**
 * Closes the connection of a request to `server` whose body has not arrived `within` its time, with
 * a 408 unless its answer has begun.
 */
export const limitRequestTime = (server: Server, within: Duration.Duration = BODY_WITHIN): Server =>
  server.on("request", (request, response) => {
    if (!hasBody(request)) return;

    const late = setTimeout(() => {
      // All of it came, whether or not anyone read it, and the answer may take its time.
      if (request.complete) return;

      const { socket } = request;

      if (response.headersSent) {
        socket.destroy();

        return;
      }

      // Closed at once, under bytes that nobody read, the connection may take the answer with it.
      const gone = setTimeout(() => socket.destroy(), Duration.toMillis(HEARD_WITHIN));

      socket.once("close", () => {
        clearTimeout(gone);
      });
      socket.end(TOO_LATE);
    }, Duration.toMillis(within));

    limits.set(request, late);
    request.once("close", () => {
      clearTimeout(late);
    });
  });

/** Lets `request` take as long as it needs. Whoever lifts the limit ends a body that stands still. */
export const liftRequestTime = (request: IncomingMessage): void => {
  clearTimeout(limits.get(request));
};
