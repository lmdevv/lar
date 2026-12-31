// The browsers browser.mjs drives: this host's Chromium, and WebKit, which by default runs on the
// Mac (MAC_HOST, `darwin` unless set), where it is the build closest to Safari: native HLS, HEVC,
// and the system's media stack. LAR_VERIFY_WEBKIT=local runs Playwright's WebKit here instead.
//
// A Mac WebKit is a Playwright browser server that one ssh starts and carries. The ssh binds a Unix
// socket in the side's state folder to the server's port, so the browser host reaches it from inside
// its network namespace too. A second ssh forwards the side's own port to the Mac, so every origin
// stays `http://localhost:<port>` there. Both remote commands end when their ssh does, so nothing
// stays on the Mac once the browser host is gone, however it went.
import { spawn } from "node:child_process";
import { randomBytes, randomInt } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

export const ENGINES = ["chromium", "webkit"];
/** Where WebKit runs: `mac`, over ssh, or `local`. */
const WEBKIT_PLACES = ["mac", "local"];

export const webkitPlace = (env = process.env) => {
  const place = env.LAR_VERIFY_WEBKIT || "mac";
  if (!WEBKIT_PLACES.includes(place)) throw new Error(`LAR_VERIFY_WEBKIT must be ${WEBKIT_PLACES.join(" or ")}, not "${place}"`);
  return place;
};

/** The name of the page a command acts on when it names none. Each engine has its own. */
export const defaultPage = (app, engine) =>
  `${app === "music" || app === "account" ? app : "main"}${engine === "webkit" ? "-webkit" : ""}`;

/**
 * What plays in a video element, from its `currentSrc`: `mse` for Media Source Extensions, which the
 * HLS player feeds, `native-hls` for a playlist the browser plays by itself, or `file`.
 */
export const sourceOf = (currentSrc) => {
  if (!currentSrc) return "none";
  if (currentSrc.startsWith("blob:")) return "mse";
  return new URL(currentSrc).pathname.startsWith("/media/hls/") ? "native-hls" : "file";
};

/**
 * Runs each piece of work once every earlier one that shares a name with it is over. `gone` tells
 * that the piece's caller left: one still waiting is dropped, and one at work no longer holds up the
 * rest, since an expression that never settles would hold them forever.
 */
export const lineUp = () => {
  const last = new Map();
  return (names, work, gone = new Promise(() => {})) => {
    let left = false;
    void gone.then(() => (left = true));
    const before = Promise.all(names.map((name) => last.get(name)));
    const done = before.then(() => {
      if (left) throw new Error("the command's caller is gone");
      return work();
    });
    const over = Promise.race([done.catch(() => {}), Promise.all([before, gone])]).then(() => {
      for (const name of names) if (last.get(name) === over) last.delete(name);
    });
    for (const name of names) last.set(name, over);
    return done;
  };
};

const require = createRequire(import.meta.url);

/** Playwright's own package behind @playwright/test, which a WebKit server must match exactly. */
const playwrightCore = () => {
  const playwright = createRequire(require.resolve("@playwright/test")).resolve("playwright");
  const folder = dirname(createRequire(playwright).resolve("playwright-core/package.json"));
  return { folder, version: JSON.parse(readFileSync(join(folder, "package.json"), "utf8")).version };
};

const SSH = [
  "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=4",
  // A shared connection would outlive this ssh, and its forwards with it.
  "-o", "ControlMaster=no", "-o", "ControlPath=none", "-o", "ExitOnForwardFailure=yes",
];
const quoted = (text) => `'${text.replaceAll("'", `'\\''`)}'`;
const onMac = (script) => `export PATH="/etc/profiles/per-user/$USER/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; ${script}`;

/** Starts ssh and collects what it prints. `said` is settled by `until`, or refused when ssh ends first. */
const startSsh = (mac, options, script, { until, ms }) => {
  const child = spawn("ssh", [...SSH, ...options, mac, onMac(script)], { stdio: ["pipe", "pipe", "pipe"] });
  child.stdin.on("error", () => {});
  let stdout = "";
  let stderr = "";
  child.ended = new Promise((resolve) => child.once("close", resolve));
  child.said = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`${mac} did not answer within ${ms / 1000}s: ${stderr.trim()}`));
    }, ms);
    const look = () => until.test(stdout) && (clearTimeout(timer), resolve(stdout));
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      stdout = (stdout + chunk).slice(-4096);
      look();
    });
    child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr = (stderr + chunk).slice(-4096)));
    child.once("error", (error) => (clearTimeout(timer), reject(new Error(`could not run ssh: ${error.message}`))));
    child.once("close", (code) => (clearTimeout(timer), reject(new Error(stderr.trim() || `ssh to ${mac} exited ${code}`))));
  });
  child.said.catch(() => {});
  return child;
};

/**
 * Ends an ssh and its forwards at once. Asking it to finish by closing its input would wait for the
 * connections WebKit keeps open through it. Its remote command ends either way, as its input closes.
 */
const endSsh = async (child) => {
  child?.kill();
  await child?.ended;
};

// Runs on the Mac: a WebKit server that stops when its input ends.
const SERVER = `
const [folder, port, wsPath] = process.argv.slice(1);
const { webkit } = require(folder);
webkit.launchServer({ host: "127.0.0.1", port: Number(port), wsPath, handleSIGHUP: true }).then((server) => {
  const stop = () => server.close().finally(() => process.exit(0));
  process.stdin.on("end", stop).on("error", stop).resume();
  server.on("close", () => process.exit(1));
  console.log("webkit ready");
}, (error) => { console.error(error.message); process.exit(1); });
`;

/**
 * The Mac's WebKit for one side. It runs on the host's own network, with the side's state folder as
 * its working folder, since a socket address holds at most 107 bytes. `socket` is a name in it.
 */
export const macWebkit = ({ port, socket, mac = process.env.MAC_HOST || "darwin" }) => {
  let server;
  let forward;
  let stopped = false;
  const activeSsh = new Set();
  const alive = (child) => child !== undefined && child.exitCode === null && child.signalCode === null;
  const runSsh = (options, script, opts) => {
    const child = startSsh(mac, options, script, opts);
    activeSsh.add(child);
    void child.ended.finally(() => activeSsh.delete(child));
    return child;
  };

  // The package goes to the Mac once per version. It arrives under a name of its own and takes the
  // shared one by a rename, which fails when another run's is there already.
  const installCore = async ({ folder, version }) => {
    const remote = `media-ios/tools/playwright-core-${version}`;
    const there = runSsh([], `[ -f "$HOME/${remote}/package.json" ] && echo there || echo missing`, { until: /there|missing/u, ms: 30_000 });
    const found = await there.said;
    await there.ended;
    if (stopped) throw new Error("WebKit host is stopped");
    if (found.includes("missing")) {
      const script = [
        `set -e; mkdir -p "$HOME/media-ios/tools"; new="$(mktemp -d "$HOME/${remote}.XXXXXX")"; tar -xzf - -C "$new"`,
        `node -e 'try { require("fs").renameSync(process.argv[1], process.argv[2]) } catch { require("fs").rmSync(process.argv[1], { recursive: true }) }' "$new" "$HOME/${remote}"`,
        `[ -f "$HOME/${remote}/package.json" ] && echo installed`,
      ].join("; ");
      const install = runSsh([], script, { until: /installed/u, ms: 120_000 });
      const tar = spawn("tar", ["-czhf", "-", "-C", folder, "."], { stdio: ["ignore", "pipe", "inherit"] });
      tar.once("error", () => install.kill());
      tar.stdout.pipe(install.stdin);
      await install.said;
      await install.ended;
    }
    return remote;
  };

  const start = async () => {
    if (stopped) throw new Error("WebKit host is stopped");
    const core = playwrightCore();
    const remote = await installCore(core);
    const wsPath = `/${randomBytes(16).toString("hex")}`;
    // Nothing says which of the Mac's ports is free before the server takes one, so a taken one is
    // answered with another.
    for (let tries = 1; ; tries += 1) {
      if (stopped) throw new Error("WebKit host is stopped");
      const remotePort = randomInt(49_152, 65_536);
      rmSync(socket, { force: true });
      const child = runSsh(
        ["-o", "StreamLocalBindUnlink=yes", "-o", "StreamLocalBindMask=0177", "-L", `./${socket}:127.0.0.1:${remotePort}`],
        `exec node -e ${quoted(SERVER)} "$HOME/${remote}" ${remotePort} ${wsPath}`,
        { until: /webkit ready/u, ms: 60_000 },
      );
      try {
        await child.said;
        if (stopped) {
          await endSsh(child);
          throw new Error("WebKit host is stopped");
        }
        return { child, wsPath };
      } catch (error) {
        if (stopped) {
          await endSsh(child);
          throw new Error("WebKit host is stopped");
        }
        if (error.message.includes("EADDRINUSE") && tries < 5) continue;
        if (/Executable doesn't exist/u.test(error.message)) {
          throw new Error(`${mac} has no WebKit for Playwright ${core.version}; install it with \`ssh ${mac} 'export PATH=/opt/homebrew/bin:$PATH; node ${remote}/cli.js install webkit'\``);
        }
        throw new Error(`WebKit did not start on ${mac}: ${error.message}`);
      }
    }
  };

  const reaches = async () => {
    if (stopped) return false;
    let wantHealth = false;
    try {
      const local = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(2_000) });
      wantHealth = local.ok && (await local.text()).includes('"backend":"connected"');
    } catch {
      wantHealth = false;
    }
    if (stopped) return false;
    const probe = wantHealth
      ? `curl -fsS --max-time 5 http://localhost:${port}/api/health | grep -qF '"backend":"connected"' && echo yes || echo no`
      : `curl -fsS -o /dev/null --max-time 5 http://localhost:${port}/ && echo yes || echo no`;
    const check = runSsh([], probe, { until: /yes|no/u, ms: 20_000 });
    try {
      const answer = await check.said;
      await check.ended;
      return !stopped && answer.includes("yes");
    } catch (error) {
      if (stopped) return false;
      throw error;
    }
  };

  // One change to the forward at a time, so nobody takes one that is still starting for a working one.
  let turn = Promise.resolve();
  const next = (change) => {
    const done = turn.then(change);
    turn = done.catch(() => {});
    return done;
  };

  const forwardPort = async () => {
    if (stopped || alive(forward) || existsSync("ios_offline")) return;
    const child = runSsh(["-R", `${port}:127.0.0.1:${port}`], "echo forwarded; exec cat >/dev/null", { until: /forwarded/u, ms: 30_000 });
    forward = child;
    try {
      await child.said;
      if (stopped) {
        if (forward === child) forward = undefined;
        await endSsh(child);
      }
    } catch (error) {
      if (forward === child) forward = undefined;
      if (stopped) {
        await endSsh(child);
        return;
      }
      // `ios up` forwards the same port with an ssh of its own, which serves WebKit as well.
      if (!(await reaches())) {
        if (stopped) return;
        throw new Error(`${mac} can't reach this side on port ${port}: ${error.message}`);
      }
    }
  };

  return {
    /** Starts the server unless it runs. Answers the path a client connects to on `socket`. */
    start: async () => {
      if (stopped) throw new Error("WebKit host is stopped");
      if (!server) {
        const starting = start();
        server = starting;
        starting.then(({ child }) => child.ended).catch(() => {}).then(() => {
          if (server === starting) server = undefined;
        });
      }
      return (await server).wsPath;
    },
    /** Makes the side's port reach the Mac, unless `ios offline on` cut it off. */
    forward: () => next(forwardPort),
    /** Gives the side's port on the Mac up, for the forward `ios up` makes of it. */
    yieldForward: () =>
      next(async () => {
        const child = forward;
        forward = undefined;
        await endSsh(child);
      }),
    stop: async () => {
      stopped = true;
      for (const child of activeSsh) child.kill();
      const stopForward = next(async () => {
        const child = forward;
        forward = undefined;
        await endSsh(child);
      });
      const running = await server?.catch(() => undefined);
      await Promise.all([stopForward, endSsh(running?.child)]);
      rmSync(socket, { force: true });
    },
  };
};

const ACTIONS = ["start", "forward", "yieldForward", "stop"];

/** Answers `macWebkitThrough` on a Unix socket with what `webkit` does, so a namespace reaches it. */
export const serveMacWebkit = (webkit) =>
  createServer(async (request, response) => {
    const action = request.url.slice(1);
    try {
      if (!ACTIONS.includes(action)) throw new Error(`no action ${action}`);
      response.end(JSON.stringify({ ok: true, value: await webkit[action]() }));
    } catch (error) {
      response.end(JSON.stringify({ ok: false, error: error.message }));
    }
  });

/** The same WebKit from inside the namespace, through `serveMacWebkit`'s socket. */
export const macWebkitThrough = (control) =>
  Object.fromEntries(
    ACTIONS.map((action) => [
      action,
      () =>
        new Promise((resolve, reject) => {
          const request = httpRequest({ socketPath: control, method: "POST", path: `/${action}` }, (response) => {
            let text = "";
            response.setEncoding("utf8").on("data", (chunk) => (text += chunk));
            response.on("end", () => {
              const { ok, value, error } = JSON.parse(text);
              if (ok) resolve(value);
              else reject(new Error(error));
            });
          });
          request.on("error", reject);
          request.end();
        }),
    ]),
  );
