import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { defaultPage, lineUp, sourceOf, webkitPlace } from "./lib/browser-engine.mjs";
import { standInEnv } from "./lib/test-shell.mjs";

const here = (file) => fileURLToPath(new URL(file, import.meta.url));
const browserJs = here("browser.mjs");
const isolatable = spawnSync(here("../../../../scripts/private-network.sh"), ["true"]).status === 0;
const mac = process.env.MAC_HOST || "darwin";
const scratch = mkdtempSync(join(tmpdir(), "browser-engine-test-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

const chromium = () => {
  if (process.env.CHROMIUM_PATH || !existsSync("/etc/NIXOS")) return process.env.CHROMIUM_PATH ?? "";
  return spawnSync("sh", ["-c", "command -v chromium"], { encoding: "utf8" }).stdout.trim();
};

// Why the Mac's WebKit can't be tested from here, or false when it can.
const offline = () => {
  const found = spawnSync(
    "ssh",
    ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", mac, "export PATH=/opt/homebrew/bin:$PATH; ls -d ~/Library/Caches/ms-playwright/webkit-* && node -v"],
    { encoding: "utf8", timeout: 15_000 },
  );
  return found.status === 0 ? false : `no Mac with Playwright's WebKit answers as ${mac}`;
};

const page = `<!doctype html><title>app</title><main><h1>app</h1><video></video><output></output>
<button onclick="this.textContent = 'Pressed'">Press</button></main>`;

/** A browser host on a server of its own, and a function that runs one command on it. */
const startHost = async (name, env) => {
  const state = join(scratch, name);
  mkdirSync(state, { recursive: true });
  const server = createServer((request, response) => {
    if (request.url.endsWith(".m3u8")) return response.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" }).end("#EXTM3U\n");
    response.writeHead(200, { "content-type": "text/html" }).end(page);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://localhost:${server.address().port}`;
  const host = spawn("node", [browserJs, "serve", "--state", state, "--base", `${origin}/movies/`, "--account", origin, "--music", `${origin}/music`], {
    env: { ...process.env, CHROMIUM_PATH: chromium(), ...env },
    stdio: ["ignore", "ignore", "inherit"],
  });
  for (let tries = 0; !existsSync(join(state, "browser.sock")); tries += 1) {
    assert.ok(tries < 300 && host.exitCode === null, "the browser host started");
    await sleep(100);
  }
  const run = (args, options = {}) =>
    new Promise((resolve) => {
      execFile("node", [browserJs, "--state", state, ...args], { encoding: "utf8", ...options }, (error, stdout, stderr) =>
        resolve({ status: error ? error.code : 0, stdout: stdout.trim(), stderr }),
      );
    });
  return {
    origin,
    run: (...args) => run(args),
    runWith: run,
    async stop() {
      const ended = new Promise((resolve) => host.once("exit", resolve));
      host.kill("SIGTERM");
      await ended;
      server.closeAllConnections();
      server.close();
      return existsSync(join(state, "browser.sock"));
    },
  };
};

describe("browser engines", () => {
  test("names a page of its own per engine", () => {
    assert.deepEqual(
      [defaultPage(undefined, undefined), defaultPage("music", "chromium"), defaultPage("movies", "webkit"), defaultPage("music", "webkit")],
      ["main", "music", "main-webkit", "music-webkit"],
    );
  });

  test("tells native HLS from a file and from Media Source Extensions", () => {
    assert.equal(sourceOf(""), "none");
    assert.equal(sourceOf("blob:http://localhost:1/2"), "mse");
    assert.equal(sourceOf("http://localhost:1/media/hls/abc/main.m3u8?token=x"), "native-hls");
    assert.equal(sourceOf("http://localhost:1/media/file/abc?next=/media/hls/"), "file");
  });

  test("refuses a place for WebKit it doesn't know", () => {
    assert.equal(webkitPlace({}), "mac");
    assert.equal(webkitPlace({ LAR_VERIFY_WEBKIT: "local" }), "local");
    assert.throws(() => webkitPlace({ LAR_VERIFY_WEBKIT: "windows" }), /must be mac or local/);
  });
});

describe("the line of a page's commands", () => {
  test("runs one at a time in order, and pages side by side", async () => {
    const line = lineUp();
    const seen = [];
    const step = (name, ms) => async () => {
      seen.push(`${name} starts`);
      await sleep(ms);
      seen.push(`${name} ends`);
    };
    await Promise.all([line(["a"], step("a1", 60)), line(["a"], step("a2", 0)), line(["b"], step("b1", 20)), line(["c", "a"], step("c1", 0))]);
    assert.deepEqual(seen, ["a1 starts", "b1 starts", "b1 ends", "a1 ends", "a2 starts", "a2 ends", "c1 starts", "c1 ends"]);
  });

  test("goes on after a command that fails, and past one whose caller left", async () => {
    const line = lineUp();
    await assert.rejects(line(["a"], () => Promise.reject(new Error("no"))), /no/);
    let leave;
    const gone = new Promise((resolve) => (leave = resolve));
    void line(["a"], () => new Promise(() => {}), gone);
    let ran = false;
    const dropped = line(["a"], () => (ran = true), gone);
    const next = line(["a"], () => "next");
    leave();
    await assert.rejects(dropped, /caller is gone/);
    assert.equal(await next, "next");
    assert.equal(ran, false);
  });
});

describe("a Mac that can't run WebKit", () => {
  const bin = join(scratch, "bin");
  // `ssh` stands in for the Mac: it has the package, and its server fails as $FAKE_SSH says.
  before(() => {
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      join(bin, "ssh"),
      `#!/usr/bin/env bash
case "\${@: -1}" in
  *"echo there"*) echo there ;;
  *"exec node"*) echo "$FAKE_SSH" >&2; exit 1 ;;
esac
`,
      { mode: 0o755 },
    );
  });

  const startWith = async (message) => {
    const code = `import { macWebkit } from ${JSON.stringify(here("lib/browser-engine.mjs"))};
      const webkit = macWebkit({ port: 1, socket: "webkit.sock", mac: "stand-in" });
      await webkit.start().then(() => console.log("started"), (error) => console.log(error.message));
      await webkit.stop();`;
    return spawnSync("node", ["--input-type=module", "-e", code], { encoding: "utf8", cwd: scratch, env: { ...standInEnv(bin), FAKE_SSH: message } }).stdout;
  };

  test("names the command that installs the browser", async () => {
    assert.match(await startWith("browserType.launchServer: Executable doesn't exist at /x"), /stand-in has no WebKit for Playwright [\d.]+; install it with `ssh stand-in .*cli\.js install webkit'`/);
  });

  test("says why the server did not start", async () => {
    assert.match(await startWith("ssh: connect to host stand-in port 22: No route to host"), /WebKit did not start on stand-in: ssh: .*No route to host/);
  });

  test("stop leaves no orphan ssh forward when a forward is queued behind yieldForward", () => {
    const raceBin = join(scratch, "race-bin");
    const raceState = join(scratch, "race-state");
    const pidLog = join(scratch, "race-ssh.pids");
    mkdirSync(raceBin, { recursive: true });
    mkdirSync(raceState, { recursive: true });
    writeFileSync(
      join(raceBin, "ssh"),
      `#!/usr/bin/env bash
if [[ "$*" == *"echo forwarded"* ]]; then
  echo "$$" >> ${JSON.stringify(pidLog)}
  sleep 0.2
  echo forwarded
  exec sleep 60
else
  echo no
  exit 0
fi
`,
      { mode: 0o755 },
    );
    const code = `import { existsSync, readFileSync } from "node:fs";
      import { macWebkit } from ${JSON.stringify(here("lib/browser-engine.mjs"))};
      const wk = macWebkit({ port: 19999, socket: "webkit.sock", mac: "stand-in" });
      const f1 = wk.forward().catch(() => {});
      await new Promise((r) => setTimeout(r, 50));
      const y = wk.yieldForward();
      const f2 = wk.forward().catch(() => {});
      await wk.stop();
      await Promise.allSettled([f1, y, f2]);
      await new Promise((r) => setTimeout(r, 300));
      const pids = existsSync(${JSON.stringify(pidLog)}) ? readFileSync(${JSON.stringify(pidLog)}, "utf8").trim().split("\\n").filter(Boolean).map(Number) : [];
      const alive = pids.filter((p) => { try { process.kill(p, 0); return true; } catch { return false; } });
      for (const p of alive) try { process.kill(p, "SIGKILL"); } catch {}
      console.log(JSON.stringify({ alive }));`;
    const run = spawnSync("node", ["--input-type=module", "-e", code], {
      encoding: "utf8",
      cwd: raceState,
      env: standInEnv(raceBin),
    });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(JSON.parse(run.stdout.trim()), { alive: [] });
  });

  test("SIGTERM stops the browser host promptly while Mac WebKit start is in flight", async () => {
    const slowBin = join(scratch, "slow-wk-bin");
    mkdirSync(slowBin, { recursive: true });
    const sshStarted = join(scratch, "slow-wk.started");
    writeFileSync(
      join(slowBin, "ssh"),
      `#!/usr/bin/env bash
case "\${@: -1}" in
  *"echo there"*) echo there; exit 0 ;;
  *"echo forwarded"*) echo forwarded; exec sleep 60 ;;
  *"exec node"*) touch ${JSON.stringify(sshStarted)}; exec sleep 60 ;;
esac
exit 0
`,
      { mode: 0o755 },
    );
    const server = createServer((request, response) => response.writeHead(200).end("ok"));
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    try {
      for (const network of isolatable ? ["host", "isolated"] : ["host"]) {
        const state = join(scratch, `slow-wk-${network}`);
        mkdirSync(state, { recursive: true });
        rmSync(sshStarted, { force: true });
        const env = { ...standInEnv(slowBin), CHROMIUM_PATH: chromium(), MAC_HOST: "slow-mac", LAR_VERIFY_BROWSER_NETWORK: network, LAR_VERIFY_WEBKIT: "mac" };
        const host = spawn("node", [browserJs, "serve", "--state", state, "--base", `http://localhost:${port}/movies/`, "--account", `http://localhost:${port}`], {
          env,
          stdio: ["ignore", "ignore", "pipe"],
        });
        const hostDone = new Promise((resolve) => host.once("exit", (code, signal) => resolve({ code, signal })));
        for (let tries = 0; !existsSync(join(state, "browser.sock")); tries += 1) {
          assert.ok(tries < 200 && host.exitCode === null);
          await sleep(50);
        }
        const cmd = spawn("node", [browserJs, "--state", state, "--engine", "webkit", "open", "/"], { env, stdio: "ignore" });
        try {
          for (let tries = 0; !existsSync(sshStarted); tries += 1) {
            assert.ok(tries < 200);
            await sleep(50);
          }
          host.kill("SIGTERM");
          const result = await Promise.race([hostDone, sleep(5_000).then(() => ({ timeout: true }))]);
          assert.equal(result.timeout, undefined, `${network} browser host must not stall on SIGTERM during WebKit start`);
          assert.equal(result.code, 0, `${network} exit`);
        } finally {
          cmd.kill("SIGKILL");
          if (host.exitCode === null) host.kill("SIGKILL");
        }
      }
    } finally {
      server.close();
    }
  });

  test("SIGTERM stops the browser host promptly while Mac WebKit forward falls back to reaches()", async () => {
    const reachesBin = join(scratch, "slow-reaches-bin");
    mkdirSync(reachesBin, { recursive: true });
    const reachesStarted = join(scratch, "slow-reaches.started");
    writeFileSync(
      join(reachesBin, "ssh"),
      `#!/usr/bin/env bash
case "\${@: -1}" in
  *"echo forwarded"*) echo "Warning: remote port forwarding failed" >&2; exit 255 ;;
  *"curl -fsS"*) touch ${JSON.stringify(reachesStarted)}; exec sleep 60 ;;
esac
exit 0
`,
      { mode: 0o755 },
    );
    const server = createServer((request, response) => response.writeHead(200).end("ok"));
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    try {
      for (const network of isolatable ? ["host", "isolated"] : ["host"]) {
        const state = join(scratch, `slow-reaches-${network}`);
        mkdirSync(state, { recursive: true });
        rmSync(reachesStarted, { force: true });
        const env = { ...standInEnv(reachesBin), CHROMIUM_PATH: chromium(), MAC_HOST: "slow-mac", LAR_VERIFY_BROWSER_NETWORK: network, LAR_VERIFY_WEBKIT: "mac" };
        const host = spawn("node", [browserJs, "serve", "--state", state, "--base", `http://localhost:${port}/movies/`, "--account", `http://localhost:${port}`], {
          env,
          stdio: ["ignore", "ignore", "pipe"],
        });
        const hostDone = new Promise((resolve) => host.once("exit", (code, signal) => resolve({ code, signal })));
        for (let tries = 0; !existsSync(join(state, "browser.sock")); tries += 1) {
          assert.ok(tries < 200 && host.exitCode === null);
          await sleep(50);
        }
        const cmd = spawn("node", [browserJs, "--state", state, "--engine", "webkit", "open", "/"], { env, stdio: "ignore" });
        try {
          for (let tries = 0; !existsSync(reachesStarted); tries += 1) {
            assert.ok(tries < 200);
            await sleep(50);
          }
          host.kill("SIGTERM");
          const result = await Promise.race([hostDone, sleep(4_000).then(() => ({ timeout: true }))]);
          assert.equal(result.timeout, undefined, `${network} browser host must not stall on SIGTERM during reaches()`);
          assert.equal(result.code, 0, `${network} exit`);
        } finally {
          cmd.kill("SIGKILL");
          if (host.exitCode === null) host.kill("SIGKILL");
        }
      }
    } finally {
      server.close();
    }
  });
});

describe("a host with Chromium", () => {
  let host;
  before(async () => {
    host = await startHost("chromium", { MAC_HOST: "unreachable.invalid", LAR_VERIFY_BROWSER_NETWORK: "host" });
  });
  after(() => host?.stop());

  test("creates one page for commands that arrive together, and runs them in order", async () => {
    // Each evaluates in the page the first one opened, so two pages would show one mark each.
    const mark = (text) => host.run("--page", "new", "eval", "--js", `new Promise((done) => setTimeout(() => done((window.marks ??= []).push("${text}")), 100))`);
    const counts = (await Promise.all([mark("a"), mark("b"), mark("c")])).map((result) => result.stdout);
    assert.deepEqual(counts.sort(), ["1", "2", "3"]);
    assert.equal((await host.run("pages")).stdout.split("\n").filter((line) => line.startsWith("new\t")).length, 1);
  });

  test("answers about the host and other pages while one page is busy", async () => {
    const busy = host.run("--page", "busy", "eval", "--js", "new Promise((done) => setTimeout(done, 3000))");
    const first = await Promise.race([busy.then(() => "busy"), host.run("network").then(() => "network")]);
    assert.equal(first, "network");
    assert.equal((await host.run("--page", "other", "eval", "--js", "1")).stdout, "1");
    await busy;
  });

  test("frees a page from a command whose caller stopped waiting", async () => {
    await host.runWith(["--page", "stuck", "eval", "--js", "new Promise(() => {})", "--timeout", "0"]);
    assert.equal((await host.run("--page", "stuck", "eval", "--js", "2")).stdout, "2");
  });

  test("reports a playlist the browser plays by itself as native HLS", async () => {
    await host.run("--page", "hls", "open", "/");
    await host.run("--page", "hls", "eval", "--js", "void (document.querySelector('video').src = '/media/hls/x/main.m3u8')");
    assert.equal(JSON.parse((await host.run("--page", "hls", "video")).stdout).source, "native-hls");
  });

  test("keeps a phone page in Chromium, and an engine to its page", async () => {
    assert.equal((await host.run("--page", "phone", "--device", "iPhone 15", "open", "/")).status, 0);
    assert.doesNotMatch((await host.run("pages")).stdout, /webkit/);
    const mixed = await host.run("--page", "phone", "--engine", "webkit", "open", "/");
    assert.match(mixed.stderr, /page phone is a chromium page; name another --page for webkit/);
    const unknown = await host.run("--engine", "gecko", "open", "/");
    assert.equal(unknown.status, 2);
    assert.match(unknown.stderr, /--engine must be chromium or webkit, not "gecko"/);
  });

  test("fails a WebKit command alone when the Mac is out of reach", async () => {
    const result = await host.run("--engine", "webkit", "open", "/");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /unreachable\.invalid/);
    assert.equal((await host.run("open", "/")).status, 0);
  });
});

// Both hosts run at once, as two sides of a run do.
describe("the Mac's WebKit", { skip: offline(), concurrency: true }, () => {
  for (const network of ["isolated", "host"]) {
    test(`drives a page from the ${network} network and leaves nothing behind`, { skip: network === "isolated" && !isolatable && "no private network here" }, async () => {
      const host = await startHost(`mac-${network}`, { LAR_VERIFY_BROWSER_NETWORK: network, LAR_VERIFY_WEBKIT: "mac" });
      try {
        const webkit = (...args) => host.run("--engine", "webkit", ...args);
        const opened = await webkit("open", "/title/1");
        assert.equal(opened.status, 0, opened.stderr);
        assert.equal(opened.stdout, `${host.origin}/movies/title/1`);
        assert.match((await webkit("eval", "--js", "navigator.userAgent")).stdout, /Macintosh.*Version\/[\d.]+ Safari/);
        assert.equal((await webkit("eval", "--js", "document.createElement('video').canPlayType('application/vnd.apple.mpegurl')")).stdout, '"maybe"');
        await webkit("click", "--role", "button");
        assert.match((await webkit("snapshot")).stdout, /button "Pressed"/);
        const shot = join(scratch, `${network}.png`);
        assert.equal((await webkit("screenshot", "--path", shot)).stdout, shot);
        assert.ok(statSync(shot).size > 500);
        const clip = join(scratch, `${network}.mp4`);
        assert.equal((await webkit("record-start", "--path", clip)).status, 0);
        await webkit("open", "/title/recorded");
        await sleep(300);
        assert.equal((await webkit("record-stop")).stdout, clip);
        assert.ok(statSync(clip).size > 500);
        assert.match(spawnSync("ffmpeg", ["-hide_banner", "-i", clip], { encoding: "utf8" }).stderr, /Video: h264/);
        assert.match((await host.run("pages")).stdout, /^main-webkit\tmovies\t\S+\twebkit$/m);
        // `ios up` takes the port over, and the next command takes it back when nobody holds it.
        assert.equal((await host.run("yield-forward")).status, 0);
        assert.equal((await webkit("open", "/title/2")).status, 0);
      } finally {
        assert.equal(await host.stop(), false, "its sockets are gone");
      }
      const left = spawnSync("ps", ["-ww", "-A", "-o", "args="], { encoding: "utf8" }).stdout.split("\n");
      assert.deepEqual(left.filter((line) => line.startsWith("ssh ") && line.includes(`-R ${new URL(host.origin).port}:`)), []);
    });
  }
});
