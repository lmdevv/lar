import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";

import { HealthResponse } from "@lar-media/contracts/media-playback";
import { Predicate, Schema } from "effect";

/** A stand-in for a Lar server: its health check, and a small page at each path the apps use. */
export interface FixtureServer {
  /** The server's origin, such as `http://127.0.0.1:41234`. */
  readonly origin: string;
  /** Its host and port, as a person types it, such as `127.0.0.1:41234`. */
  readonly host: string;
  /** Stops answering, closing every open connection. */
  readonly stop: () => Promise<void>;
  /** Answers again, on the same port. */
  readonly restart: () => Promise<void>;
}

/** A page outside the server, which the apps open in the browser. */
export const OUTSIDE_URL = "https://example.com/outside";

const HEALTH = JSON.stringify(
  Schema.encodeSync(HealthResponse)({
    status: "ok",
    release: "0.13.0",
    activeStreams: 0,
    runsAwaitingExit: 0,
    hardwareAcceleration: "none",
    backend: "connected",
  }),
);

const page = (title: string, body: string): string =>
  `<!doctype html><title>${title}</title><h1>${title}</h1>${body}`;

const LINKS = `
  <a href="/">Account</a>
  <a href="/movies/">Movies</a>
  <a href="/music/">Music</a>
  <a href="${OUTSIDE_URL}">Outside</a>
  <a href="mailto:owner@example.com">Mail</a>`;

/**
 * The account client at `/` signs in, then moves to `/home` without a page load, as its router
 * does for a personal device.
 */
const PAGES: ReadonlyMap<string, string> = new Map([
  ["/", page("Account", `<button onclick="history.pushState(null, '', '/home')">Sign in</button>`)],
  ["/home", page("Apps", LINKS)],
  ["/movies/", page("Movies", LINKS)],
  ["/music/", page("Music", LINKS)],
]);

const answer = (request: IncomingMessage, response: ServerResponse): void => {
  const path = request.url ?? "/";
  const html = PAGES.get(path);

  if (path === "/api/health") {
    response.writeHead(200, { "content-type": "application/json" }).end(HEALTH);
  } else if (path === "/movies" || path === "/music") {
    response.writeHead(308, { location: `${path}/` }).end();
  } else if (html === undefined) {
    response.writeHead(404).end();
  } else {
    response.writeHead(200, { "content-type": "text/html" }).end(html);
  }
};

/** Starts a fixture server on a free loopback port. */
export const startFixture = async (): Promise<FixtureServer> => {
  const server = createServer(answer);

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();

  if (address === null || Predicate.isString(address)) throw new Error("Not listening on TCP");

  const host = `127.0.0.1:${address.port}`;

  return {
    origin: `http://${host}`,
    host,
    stop: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
      }),
    restart: () =>
      new Promise<void>((resolve) => server.listen(address.port, "127.0.0.1", resolve)),
  };
};

/** A loopback address where nothing listens. */
export const silentHost = async (): Promise<string> => {
  const fixture = await startFixture();

  await fixture.stop();

  return fixture.host;
};

/**
 * A loopback address that takes every request and never answers, until `close`, as a server that
 * hangs does.
 */
export const stalledHost = async (): Promise<{
  readonly host: string;
  readonly close: () => void;
}> => {
  const server = createServer(() => undefined);

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();

  if (address === null || Predicate.isString(address)) throw new Error("Not listening on TCP");

  return {
    host: `127.0.0.1:${address.port}`,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
};
