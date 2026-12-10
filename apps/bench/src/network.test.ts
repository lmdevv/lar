import { createServer } from "node:http";
import { connect } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { listenOnFreePort } from "./listen.ts";
import {
  connectTarget,
  isMcpRequest,
  isPublicAddress,
  openNetwork,
  PROXY_SOCKET,
  STACK_SOCKET,
} from "./network.ts";
import type { Network } from "./network.ts";

describe("isPublicAddress", () => {
  it.each([
    "127.0.0.1",
    "10.1.2.3",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.10",
    "169.254.169.254",
    "100.64.0.1",
    "100.127.255.254",
    "0.0.0.0",
    "224.0.0.1",
    "::1",
    "::",
    "fd7a:115c:a1e0::1",
    "fe80::1",
    "::ffff:127.0.0.1",
    "::ffff:10.0.0.1",
    "::127.0.0.1",
    "::7f00:1",
    "fec0::1",
    "2001::1",
    "2001:db8::1",
    "2002:7f00:1::1",
    "3fff::1",
    "not an address",
  ])("refuses %s", (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });

  it.each([
    "1.1.1.1",
    "8.8.8.8",
    "172.32.0.1",
    "100.128.0.1",
    "2606:4700:4700::1111",
    "2a00:1450:4001::200e",
  ])("allows %s", (address) => {
    expect(isPublicAddress(address)).toBe(true);
  });
});

describe("connectTarget", () => {
  it("reads a CONNECT request's host and port", () => {
    expect(connectTarget("CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: x\r\n\r\n")).toEqual({
      host: "api.anthropic.com",
      port: 443,
    });
    expect(connectTarget("CONNECT [2606:4700::1]:443 HTTP/1.1\r\n\r\n")).toEqual({
      host: "2606:4700::1",
      port: 443,
    });
  });

  it("reads nothing else", () => {
    expect(connectTarget("GET http://example.com/ HTTP/1.1\r\n\r\n")).toBeNull();
    expect(connectTarget("CONNECT example.com HTTP/1.1\r\n\r\n")).toBeNull();
  });
});

describe("isMcpRequest", () => {
  it.each([
    ["POST", "/mcp"],
    ["GET", "/mcp"],
    ["DELETE", "/mcp"],
    ["POST", "/mcp?session=1"],
  ])("passes on %s %s", (method, target) => {
    expect(isMcpRequest(method, target)).toBe(true);
  });

  it.each([
    ["GET", "/"],
    ["GET", "/api/health"],
    ["POST", "/api/auth/sign-in"],
    ["POST", "/convex/api/query"],
    ["POST", "/%6Dcp"],
    ["POST", "/%6dcp"],
    ["POST", "//mcp"],
    ["POST", "/mcp/../api/health"],
    ["POST", "/mcp/x"],
    ["POST", "/mcp/"],
    ["POST", "/mcpx"],
    ["POST", "/mcp;x"],
    ["POST", "/mcp#x"],
    ["POST", "/MCP"],
    ["POST", " /mcp"],
    ["POST", "http://localhost/mcp"],
    ["POST", "http://localhost/api/health"],
    ["PUT", "/mcp"],
    ["PATCH", "/mcp"],
    ["OPTIONS", "/mcp"],
    ["CONNECT", "/mcp"],
    ["post", "/mcp"],
  ])("refuses %s %s", (method, target) => {
    expect(isMcpRequest(method, target)).toBe(false);
  });
});

/**
 * Sends `request` to a Unix socket, keeping the socket open for writing as a real client would,
 * and answers everything the other end sends before it closes.
 */
const exchange = (path: string, request: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const socket = connect({ path });
    let reply = "";

    socket.on("data", (chunk: Buffer) => {
      reply += chunk.toString("utf8");
    });
    socket.on("error", reject);
    socket.on("close", () => {
      resolve(reply);
    });
    socket.write(request);
  });

/** The names the test's resolver knows. */
const NAMES = new Map([
  ["lan.example", ["192.168.1.20"]],
  ["tailnet.example", ["100.101.102.103"]],
]);

describe("openNetwork", () => {
  let dir = "";
  let network: Network | undefined;
  let stack: ReturnType<typeof createServer> | undefined;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "bench-net-"));
    stack = createServer((_request, response) => {
      response.end("the stack");
    });

    const port = await listenOnFreePort(stack, "127.0.0.1");

    // Names resolve to what the test says, never through this machine's DNS.
    network = await openNetwork(join(dir, "net"), port, {
      resolve: (host) => Promise.resolve(NAMES.get(host) ?? []),
    });
  });

  afterEach(async () => {
    await network?.close();
    await new Promise<void>((done) => {
      stack?.close(() => {
        done();
      });
    });
    await rm(dir, { recursive: true, force: true });
  });

  it("relays the stack's socket to the stack", async () => {
    const reply = await exchange(
      join(dir, "net", STACK_SOCKET),
      "GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    );

    expect(reply).toMatch(/^HTTP\/1\.1 200 OK/u);
    expect(reply).toContain("the stack");
  });

  it.each([
    ["this machine", "CONNECT 127.0.0.1:443 HTTP/1.1\r\n\r\n"],
    ["localhost by name", "CONNECT localhost:443 HTTP/1.1\r\n\r\n"],
    ["the LAN", "CONNECT 10.0.0.1:443 HTTP/1.1\r\n\r\n"],
    ["a LAN name", "CONNECT lan.example:443 HTTP/1.1\r\n\r\n"],
    ["the tailnet", "CONNECT 100.64.0.1:443 HTTP/1.1\r\n\r\n"],
    ["a tailnet name", "CONNECT tailnet.example:443 HTTP/1.1\r\n\r\n"],
    ["a cloud metadata address", "CONNECT 169.254.169.254:443 HTTP/1.1\r\n\r\n"],
    ["a name that does not resolve", "CONNECT nowhere.example:443 HTTP/1.1\r\n\r\n"],
    ["a port other than 443", "CONNECT 1.1.1.1:80 HTTP/1.1\r\n\r\n"],
    ["a plain request", "GET http://1.1.1.1/ HTTP/1.1\r\n\r\n"],
  ])("refuses %s through the proxy", async (_what, request) => {
    expect(await exchange(join(dir, "net", PROXY_SOCKET), request)).toMatch(
      /^HTTP\/1\.1 403 Forbidden/u,
    );
  });
});

describe("a network that reaches no part of the stack", () => {
  it("closes every connection to the stack's socket and keeps the proxy", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bench-net-"));
    let reached = false;

    const stack = createServer((_request, response) => {
      reached = true;
      response.end("the stack");
    });

    const port = await listenOnFreePort(stack, "127.0.0.1");

    const network = await openNetwork(join(dir, "net"), port, {
      reach: "none",
      resolve: (host) => Promise.resolve(NAMES.get(host) ?? []),
    });

    try {
      expect(network.reach).toBe("none");
      expect(
        await exchange(
          join(dir, "net", STACK_SOCKET),
          "GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        ),
      ).toBe("");
      expect(reached).toBe(false);
      expect(
        await exchange(join(dir, "net", PROXY_SOCKET), "CONNECT 127.0.0.1:443 HTTP/1.1\r\n\r\n"),
      ).toMatch(/^HTTP\/1\.1 403 Forbidden/u);
    } finally {
      await network.close();
      await new Promise<void>((done) => {
        stack.close(() => {
          done();
        });
      });
      await rm(dir, { recursive: true, force: true });
    }
  });
});

/** One request the fake stack took. */
interface Took {
  readonly method: string;
  readonly target: string;
  readonly host: string;
  readonly upgrade: string | undefined;
}

describe("an MCP-only network", () => {
  let dir = "";
  let port = 0;
  let network: Network | undefined;
  let stack: ReturnType<typeof createServer> | undefined;
  const took: Array<Took> = [];

  /** Ends the event stream the stack holds open, once a test has read its first event. */
  let endStream: (() => void) | undefined;

  beforeEach(async () => {
    took.length = 0;
    dir = await mkdtemp(join(tmpdir(), "bench-net-"));
    stack = createServer((request, response) => {
      took.push({
        method: request.method ?? "",
        target: request.url ?? "",
        host: request.headers.host ?? "",
        upgrade: request.headers.upgrade,
      });

      if (request.method === "GET") {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write("data: one\n\n");
        endStream = () => response.end();

        return;
      }

      response.end(`the stack took ${request.url ?? ""}`);
    });

    port = await listenOnFreePort(stack, "127.0.0.1");
    network = await openNetwork(join(dir, "net"), port, { reach: "mcp" });
  });

  afterEach(async () => {
    endStream?.();
    endStream = undefined;
    await network?.close();
    stack?.closeAllConnections();
    await new Promise<void>((done) => {
      stack?.close(() => {
        done();
      });
    });
    await rm(dir, { recursive: true, force: true });
  });

  const socket = () => join(dir, "net", STACK_SOCKET);

  it("passes /mcp on to the stack as the stack's own address", async () => {
    const reply = await exchange(
      socket(),
      "POST /mcp HTTP/1.1\r\nHost: guest.localhost\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}",
    );

    expect(reply).toMatch(/^HTTP\/1\.1 200 OK/u);
    expect(reply).toContain("the stack took /mcp");
    expect(took).toEqual([
      { method: "POST", target: "/mcp", host: `localhost:${String(port)}`, upgrade: undefined },
    ]);
  });

  it.each([
    ["the account pages", "GET / HTTP/1.1"],
    ["the health answer", "GET /api/health HTTP/1.1"],
    ["a password sign-in", "POST /api/auth/sign-in HTTP/1.1"],
    ["the core's Convex", "POST /convex/api/query HTTP/1.1"],
    ["an encoded /mcp", "POST /%6Dcp HTTP/1.1"],
    ["a doubled slash", "POST //mcp HTTP/1.1"],
    ["a dot segment", "POST /mcp/../api/health HTTP/1.1"],
    ["a path under /mcp", "POST /mcp/x HTTP/1.1"],
    ["an absolute-form target", "GET http://localhost/api/health HTTP/1.1"],
    ["an absolute-form /mcp", "POST http://localhost/mcp HTTP/1.1"],
    ["a method MCP does not use", "PUT /mcp HTTP/1.1"],
  ])("answers %s as not found, without reaching the stack", async (_what, line) => {
    const reply = await exchange(
      socket(),
      `${line}\r\nHost: localhost\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`,
    );

    expect(reply).toMatch(/^HTTP\/1\.1 404 Not Found/u);
    expect(took).toEqual([]);
  });

  it.each([
    [
      "a WebSocket upgrade to /mcp",
      "GET /mcp HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==\r\n\r\n",
    ],
    [
      "a WebSocket upgrade to the core",
      "GET /convex/api/sync HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==\r\n\r\n",
    ],
    ["a tunnel", `CONNECT localhost:80 HTTP/1.1\r\nHost: localhost\r\n\r\n`],
    ["what is not HTTP", "SSH-2.0-OpenSSH_9.9\r\n\r\n"],
  ])("lets %s go no further", async (_what, request) => {
    const reply = await exchange(socket(), request);

    expect(reply).not.toMatch(/^HTTP\/1\.1 (101|200)/u);
    expect(took).toEqual([]);
  });

  it("checks every request on a kept-alive connection", async () => {
    const reply = await exchange(
      socket(),
      [
        "POST /mcp HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\n\r\n",
        "GET /api/health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
      ].join(""),
    );

    // The second answer follows the first's body on the same connection.
    expect(reply.match(/HTTP\/1\.1 \d{3}/gu)).toEqual(["HTTP/1.1 200", "HTTP/1.1 404"]);
    expect(took.map((each) => each.target)).toEqual(["/mcp"]);
  });

  const HIDDEN = "GET /api/health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n";

  it.each([
    [
      "a length and a chunked body at once",
      `POST /mcp HTTP/1.1\r\nHost: localhost\r\nContent-Length: 4\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n${HIDDEN}`,
    ],
    [
      "two lengths that differ",
      `POST /mcp HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\nContent-Length: ${String(HIDDEN.length)}\r\n\r\n${HIDDEN}`,
    ],
    [
      "a body longer than its length",
      `POST /mcp HTTP/1.1\r\nHost: localhost\r\nContent-Length: 2\r\n\r\n{}${HIDDEN}`,
    ],
    [
      "a chunked body spelled so only some servers read it as chunked",
      `POST /mcp HTTP/1.1\r\nHost: localhost\r\nTransfer-Encoding: xchunked\r\nContent-Length: ${String(HIDDEN.length)}\r\n\r\n${HIDDEN}`,
    ],
  ])("never passes on a request hidden in a /mcp request by %s", async (_what, request) => {
    await exchange(socket(), request);

    expect(took.filter((each) => each.target !== "/mcp")).toEqual([]);
  });

  it("streams the server's event stream as it comes", async () => {
    const client = connect({ path: socket() });
    let heard = "";

    const first = new Promise<void>((resolve) => {
      client.on("data", (chunk: Buffer) => {
        heard += chunk.toString("utf8");

        if (heard.includes("data: one")) resolve();
      });
    });

    client.write("GET /mcp HTTP/1.1\r\nHost: localhost\r\nAccept: text/event-stream\r\n\r\n");
    await first;
    client.destroy();

    expect(heard).toMatch(/^HTTP\/1\.1 200 OK/u);
    expect(heard).toContain("text/event-stream");
  });
});
