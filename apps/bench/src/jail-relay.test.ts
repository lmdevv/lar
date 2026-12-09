import { spawn } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { removeCell } from "./cell.ts";
import { listenOnFreePort } from "./listen.ts";

const RELAY = join(import.meta.dirname, "jail-relay.ts");

const O_NONBLOCK = 0o4000;

let dir = "";

afterEach(() => {
  if (dir !== "") removeCell(dir);
});

const run = (args: ReadonlyArray<string>): Promise<string> =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [RELAY, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";

    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      out += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", () => {
      resolve(out);
    });
  });

describe("the relay", () => {
  // The agent's command shares the relay's stdout. A pipe that turns non-blocking under it makes a
  // plain `tr` or `cat` fail with EAGAIN once the reader falls behind.
  it("leaves the stdout it shares with the agent blocking after it relays a connection", async () => {
    // A unix socket path has a 108-byte limit, so the folder sits in /tmp, not the test's tmpdir.
    dir = await mkdtemp("/tmp/bench-relay-");

    const socket = join(dir, "s");

    const upstream = createServer((connection) => {
      connection.end("answer");
    });

    await new Promise<void>((resolve) => {
      upstream.listen(socket, resolve);
    });

    const probe = createServer();
    const port = await listenOnFreePort(probe, "127.0.0.1");

    await new Promise((resolve) => {
      probe.close(resolve);
    });

    try {
      const out = await run([
        `${String(port)}=${socket}`,
        "--",
        "bash",
        "-c",
        // A Node client would put its stdout's flags back when it exits, so bash and cat connect.
        `exec 3<>/dev/tcp/127.0.0.1/${String(port)} && cat <&3 && echo && grep ^flags /proc/$$/fdinfo/1`,
      ]);

      expect(out).toMatch(/^answer\nflags:\s+\d+\n$/u);

      const flags = Number.parseInt(out.split(/\s+/u).at(-2) ?? "", 8);

      expect(flags & O_NONBLOCK).toBe(0);
    } finally {
      await new Promise((resolve) => {
        upstream.close(resolve);
      });
    }
  });
});
