import { createServer } from "node:http";
import type { RequestListener } from "node:http";

import { Option, Predicate } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import { findServer, parseServerOrigin } from "./server-address";

const HEALTH = JSON.stringify({
  status: "ok",
  release: "0.13.0",
  activeStreams: 0,
  runsAwaitingExit: 0,
  hardwareAcceleration: "none",
  backend: "connected",
});

const closers: Array<() => void> = [];

afterEach(() => {
  for (const close of closers.splice(0)) close();
});

/** Starts a loopback HTTP server and resolves with its host and port, such as `127.0.0.1:4000`. */
const serve = async (listener: RequestListener): Promise<string> => {
  const server = createServer(listener);

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => server.close());
  const address = server.address();

  if (address === null || Predicate.isString(address)) throw new Error("Not listening on TCP");

  return `127.0.0.1:${address.port}`;
};

/** A server whose health check answers with `body`, and which 404s every other path. */
const larServer = (body: string = HEALTH): Promise<string> =>
  serve((request, response) => {
    if (request.url === "/api/health") {
      response.writeHead(200, { "content-type": "application/json" }).end(body);
    } else {
      response.writeHead(404).end();
    }
  });

describe("findServer", () => {
  it("finds a Lar server typed without a scheme over http once https fails", async () => {
    const host = await larServer();

    expect(await findServer(host)).toStrictEqual({ ok: true, origin: `http://${host}` });
  });

  it("keeps only the origin of a URL pasted from the browser", async () => {
    const host = await larServer();

    expect(await findServer(` http://${host}/movies/title/x?play=1 `)).toStrictEqual({
      ok: true,
      origin: `http://${host}`,
    });
  });

  it("finds nothing where the health check redirects, even to a Lar server", async () => {
    const answering = await larServer();

    const redirecting = await serve((request, response) => {
      response.writeHead(308, { location: `http://${answering}${request.url ?? "/"}` }).end();
    });

    expect(await findServer(`http://${redirecting}`)).toStrictEqual({
      ok: false,
      failure: "unreachable",
    });
  });

  it("finds nothing where a server answers but is not Lar", async () => {
    const notLar = await serve((_request, response) => {
      response.writeHead(200, { "content-type": "text/html" }).end("<html>router</html>");
    });

    const down = await larServer(JSON.stringify({ status: "down" }));

    expect(await findServer(notLar)).toStrictEqual({ ok: false, failure: "unreachable" });
    expect(await findServer(down)).toStrictEqual({ ok: false, failure: "unreachable" });
  });

  it("finds nothing where nothing listens", async () => {
    const host = await larServer();

    for (const close of closers.splice(0)) close();

    expect(await findServer(`http://${host}`)).toStrictEqual({ ok: false, failure: "unreachable" });
  });

  it("refuses text that is not an address", async () => {
    const found = await Promise.all(
      ["", "   ", "ftp://nas", "http://"].map((text) => findServer(text)),
    );

    expect(found).toStrictEqual(
      Array.from({ length: 4 }, () => ({ ok: false, failure: "invalid" })),
    );
  });
});

describe("parseServerOrigin", () => {
  it("reads an http or https origin and nothing else", () => {
    expect(parseServerOrigin("https://nas.tailnet.ts.net")).toStrictEqual(
      Option.some("https://nas.tailnet.ts.net"),
    );
    expect(parseServerOrigin("http://[fd00::5]:8080")).toStrictEqual(
      Option.some("http://[fd00::5]:8080"),
    );

    for (const text of [
      "https://nas.tailnet.ts.net/",
      "https://nas.tailnet.ts.net/movies",
      "HTTPS://NAS",
      "https://nas:443",
      "ftp://nas",
      "nas",
      "",
    ]) {
      expect(parseServerOrigin(text)).toStrictEqual(Option.none());
    }
  });
});
