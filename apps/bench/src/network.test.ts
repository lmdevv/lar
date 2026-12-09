import { createServer } from "node:http";
import { connect } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { listenOnFreePort } from "./listen.ts";
import {
  connectTarget,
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
    network = await openNetwork(join(dir, "net"), port, (host) =>
      Promise.resolve(NAMES.get(host) ?? []),
    );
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
