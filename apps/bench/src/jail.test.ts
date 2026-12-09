import { existsSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, stat, statfs, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createSocketServer } from "node:net";
import { homedir, hostname, networkInterfaces, userInfo } from "node:os";
import { delimiter, dirname, join } from "node:path";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { makeCell, removeCell } from "./cell.ts";
import { HARNESSES, LIMITS } from "./harnesses.ts";
import { findOnPath, jail, JAILED, jailEnv, jailProblem, jailShell, toolPath } from "./jail.ts";
import { LANES } from "./lanes.ts";
import { listenOnFreePort } from "./listen.ts";
import type { Access, CellDirs, Limits, Server, Task } from "./model.ts";
import { openNetwork, proxyEnv, STACK_SOCKET } from "./network.ts";
import type { Network } from "./network.ts";
import { runProcess } from "./stack.ts";

/** A network for tests that only read `jail`'s arguments: nothing listens on it. */
const NO_NETWORK: Network = {
  dir: "/nonexistent/net",
  stackPort: 40_773,
  proxyPort: 3128,
  close: () => Promise.resolve(),
};

let dir = "";

let cell: CellDirs | undefined;

const theCell = (): CellDirs => {
  if (cell === undefined) throw new Error("No cell");

  return cell;
};

beforeEach(async () => {
  // Under /tmp itself, never a temp folder that names this machine's user.
  dir = await mkdtemp("/tmp/bench-jail-");
  cell = await makeCell(join(dir, "cell"));
});

afterEach(() => {
  removeCell(dir);
});

/** The `--ro-bind` and `--bind` sources and targets among `bwrap`'s arguments. */
const binds = (args: ReadonlyArray<string>) =>
  args.flatMap((arg, index) =>
    arg === "--ro-bind" || arg === "--bind"
      ? [{ kind: arg, from: args[index + 1] ?? "", to: args[index + 2] ?? "" }]
      : [],
  );

describe("jail", () => {
  it("writes only the agent's work, home, config, and log, and shows its tools read-only", async () => {
    const c = theCell();
    const shown = binds(await jail(c, NO_NETWORK, [], "/bin/sh", ["-c", "true"], {}));

    expect(shown.filter((bind) => bind.kind === "--bind")).toEqual([
      { kind: "--bind", from: c.work, to: JAILED.work },
      { kind: "--bind", from: c.home, to: JAILED.home },
      { kind: "--bind", from: c.config, to: JAILED.config },
      { kind: "--bind", from: c.log, to: JAILED.log },
    ]);
    expect(shown).toEqual(
      expect.arrayContaining([
        { kind: "--ro-bind", from: c.bin, to: JAILED.bin },
        { kind: "--ro-bind", from: c.lib, to: JAILED.lib },
        { kind: "--ro-bind", from: NO_NETWORK.dir, to: JAILED.net },
        { kind: "--ro-bind", from: join(c.etc, "passwd"), to: "/etc/passwd" },
      ]),
    );
    expect(shown.map((bind) => bind.from)).not.toContain(c.root);
  });

  it("shows no home folder of this machine, mounted disk, or /run", async () => {
    const shown = binds(await jail(theCell(), NO_NETWORK, [], "/bin/sh", [], {}));

    for (const bind of shown) {
      expect(bind.from.startsWith(homedir())).toBe(false);
      expect(bind.to).not.toMatch(/^\/(?:mnt|media|run|srv|root)(?:\/|$)/u);
      expect(bind.to).toMatch(/^(?!\/home\/|\/var\/)|^\/home\/agent(?:\/|$)|^\/var\/log\/tools$/u);
    }
  });

  it("runs the command in namespaces of its own behind the relay, with its file size limited", async () => {
    const args = await jail(theCell(), NO_NETWORK, [], "/bin/sh", ["-c", "true"], {});

    expect(args).toEqual(
      expect.arrayContaining([
        "--unshare-user",
        "--disable-userns",
        "--unshare-pid",
        "--unshare-net",
        "--unshare-cgroup",
        "--die-with-parent",
      ]),
    );
    expect(args.slice(args.indexOf("--"))).toEqual([
      "--",
      jailShell(),
      "-c",
      `ulimit -c 0 && ulimit -f 262144 && exec "$0" "$@"`,
      realpathSync(process.execPath),
      `${JAILED.net}/relay.mts`,
      `40773=${JAILED.net}/stack.sock`,
      `3128=${JAILED.net}/proxy.sock`,
      "--",
      "/bin/sh",
      "-c",
      "true",
    ]);
  });

  it("keeps its memory-backed folders small and everything else read-only", async () => {
    const args = await jail(theCell(), NO_NETWORK, [], "/bin/sh", [], {});

    const at = (flag: string, value: string) =>
      args.findIndex((arg, index) => arg === flag && args[index + 1] === value);

    expect(args.slice(at("--tmpfs", "/tmp") - 2, at("--tmpfs", "/tmp") + 2)).toEqual([
      "--size",
      String(128 * 1024 * 1024),
      "--tmpfs",
      "/tmp",
    ]);
    expect(args.slice(at("--tmpfs", "/dev/shm") - 2, at("--tmpfs", "/dev/shm") + 2)).toEqual([
      "--size",
      String(16 * 1024 * 1024),
      "--tmpfs",
      "/dev/shm",
    ]);
    expect(at("--remount-ro", "/dev")).toBeGreaterThan(at("--tmpfs", "/dev/shm"));
    expect(args.slice(args.lastIndexOf("--remount-ro"), args.indexOf("--chdir"))).toEqual([
      "--remount-ro",
      "/",
    ]);
  });

  it("shows the Nix store only as whole packages, never all of it", async () => {
    const targets = binds(await jail(theCell(), NO_NETWORK, [], "/bin/sh", [], {})).map(
      (bind) => bind.to,
    );

    expect(targets).not.toContain("/nix");
    expect(targets).not.toContain("/nix/store");
    expect(
      targets.filter(
        (target) => target.startsWith("/nix/") && !/^\/nix\/store\/[^/]+$/u.test(target),
      ),
    ).toEqual([]);
  });

  it.skipIf(!existsSync("/nix/store"))(
    "shows the packages its programs load and none of this machine's configuration",
    async () => {
      const store = binds(await jail(theCell(), NO_NETWORK, [], "/bin/sh", [], {}))
        .map((bind) => bind.to)
        .filter((target) => target.startsWith("/nix/store/"));

      expect(store).toContain(/^\/nix\/store\/[^/]+/u.exec(jailShell())?.[0]);
      expect(
        store.filter((target) =>
          /-(?:etc|system-path|home-manager-\w+|nixos-system-.+|users-groups\.json)$/u.test(target),
        ),
      ).toEqual([]);
    },
  );

  it.skipIf(!existsSync("/nix/store"))(
    "shows the store programs the agent's environment names",
    async () => {
      const nixStore = realpathSync(findOnPath("nix-store") ?? "");

      const args = await jail(theCell(), NO_NETWORK, [], "/bin/sh", [], {
        PATH: dirname(nixStore),
      });

      expect(binds(args).map((bind) => bind.to)).toContain(
        /^\/nix\/store\/[^/]+/u.exec(nixStore)?.[0],
      );
    },
  );

  it("runs as a user named agent on a host with a neutral name", async () => {
    const c = theCell();
    const args = await jail(c, NO_NETWORK, [], "/bin/sh", [], {});
    const passwd = await readFile(join(c.etc, "passwd"), "utf8");

    expect(passwd).toMatch(
      new RegExp(`^agent:x:${String(userInfo().uid)}:\\d+:agent:/home/agent:`, "u"),
    );
    expect(passwd).not.toContain(userInfo().username);
    expect(args.slice(args.indexOf("--hostname"), args.indexOf("--hostname") + 2)).toEqual([
      "--hostname",
      "devbox",
    ]);
    expect(args).not.toContain(hostname());
  });

  it("resolves no name but localhost", async () => {
    const c = theCell();

    await jail(c, NO_NETWORK, [], "/bin/sh", [], {});

    expect(await readFile(join(c.etc, "hosts"), "utf8")).toBe("127.0.0.1 localhost\n");
    expect(await readFile(join(c.etc, "nsswitch.conf"), "utf8")).toBe("hosts: files\n");
    expect(await readFile(join(c.etc, "resolv.conf"), "utf8")).not.toMatch(
      /^(?:nameserver|search|domain)\s/mu,
    );
  });

  it("shows a program at the path asked for", async () => {
    const args = await jail(
      theCell(),
      NO_NETWORK,
      [{ from: "/nix/store/x-claude", to: `${JAILED.programs}/claude` }],
      "x",
      [],
      {},
    );

    expect(binds(args)).toContainEqual({
      kind: "--ro-bind",
      from: "/nix/store/x-claude",
      to: `${JAILED.programs}/claude`,
    });
  });
});

/**
 * Why this machine cannot run the jail the harness builds, or null when it can: the harness's own
 * check (`jailProblem`), which starts that jail and reads what it prints.
 */
const probeJail = async (): Promise<string | null> => {
  const root = await mkdtemp("/tmp/bench-gate-");
  // The relay listens on the stack's port inside the jail, so a port an unprivileged user may take.
  const network = await openNetwork(join(root, "net"), NO_NETWORK.stackPort);

  try {
    return await jailProblem(join(root, "cell"), network, LIMITS);
  } finally {
    await network.close();
    removeCell(root);
  }
};

const skipReason = await probeJail();

/** A `systemd-run` that makes no scope: it runs what follows its "--" as it is. */
const NO_SCOPE = `while [ "$1" != "--" ]; do shift; done; shift; exec "$@"`;

/**
 * Runs the check with `bwrap` on `PATH` replaced by a script that runs `body`, and `systemd-run`
 * by one that runs `scope`, by default one that makes no scope.
 */
const withBwrap = async (body: string, scope = NO_SCOPE): Promise<string | null> => {
  const fakeBin = join(dir, "fake-bin");
  const before = process.env["PATH"];

  await mkdir(fakeBin);
  await writeFile(join(fakeBin, "bwrap"), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  await writeFile(join(fakeBin, "systemd-run"), `#!/bin/sh\n${scope}\n`, { mode: 0o755 });
  process.env["PATH"] = [fakeBin, before ?? ""].join(delimiter);

  try {
    return await jailProblem(join(dir, "probe"), NO_NETWORK, LIMITS);
  } finally {
    process.env["PATH"] = before;
  }
};

describe("jailProblem", () => {
  it("says why when bwrap cannot make the jail's namespaces", async () => {
    expect(await withBwrap(`echo "bwrap: setting up uid map: Permission denied" >&2; exit 1`)).toBe(
      "the jail did not start (exit 1): bwrap: setting up uid map: Permission denied",
    );
  });

  it("does not take a jail that printed nothing for one that started", async () => {
    expect(await withBwrap("exit 0")).toBe(
      "the jail lacks a network of its own: interfaces missing, expected lo",
    );
  });

  it("does not take a command that runs and prints for the jail", async () => {
    expect(await withBwrap("echo jailed")).toBe(
      "the jail lacks a network of its own: interfaces missing, expected lo",
    );
  });

  it("does not take the probe run on this machine, outside any jail, for the jail", async () => {
    // Runs what follows the relay's own "--", the probe, with no namespace at all.
    const unjailed = `n=0; while [ $# -gt 0 ] && [ $n -lt 2 ]; do [ "$1" = "--" ] && n=$((n + 1)); shift; done; exec "$@"`;

    expect(await withBwrap(unjailed)).toMatch(
      /^the jail lacks (?:a network|a host name) of its own: /u,
    );
  });

  it("does not take a jail outside a scope that holds its memory and processes", async () => {
    const jailed = ["interfaces=lo", "hostname=devbox", "cgroup=0::/", "userns=refused"].join(
      "\\n",
    );

    expect(await withBwrap(`printf '${jailed}\\n'`)).toMatch(
      /^the jail lacks a memory limit of its own: memory \S+, expected 4294967296$/u,
    );
  });

  it("says why when this machine makes no user scope", async () => {
    expect(
      await withBwrap("exit 0", `echo "Failed to connect to bus: No medium found" >&2; exit 1`),
    ).toBe("the jail did not start (exit 1): Failed to connect to bus: No medium found");
  });

  it("says when systemd-run is not on PATH", async () => {
    const before = process.env["PATH"];
    const fakeBin = join(dir, "only-bwrap");

    await mkdir(fakeBin);
    await writeFile(join(fakeBin, "bwrap"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    process.env["PATH"] = fakeBin;

    try {
      expect(await jailProblem(join(dir, "probe"), NO_NETWORK, LIMITS)).toMatch(
        /^systemd-run is not on PATH: /u,
      );
    } finally {
      process.env["PATH"] = before;
    }
  });

  it("says when bwrap is not on PATH", async () => {
    const before = process.env["PATH"];

    process.env["PATH"] = "/nonexistent";

    try {
      expect(await jailProblem(join(dir, "probe"), NO_NETWORK, LIMITS)).toBe(
        "bwrap is not on PATH",
      );
    } finally {
      process.env["PATH"] = before;
    }
  });
});

/**
 * A server on every interface of this machine, so a probe that cannot reach it shows the jail
 * stops the connection, not that nothing listens.
 */
const listenEverywhere = async () => {
  const server = createSocketServer((socket) => {
    socket.end("this machine\n");
  });

  return { server, port: await listenOnFreePort(server, "::") };
};

/** Node code the jail runs to try one connection; it prints how the attempt ended. */
const tryConnect = (options: Readonly<Record<string, string | number>>): string =>
  `const s = require("node:net").connect(${JSON.stringify(options)}); s.setTimeout(3000); s.on("data", (d) => { console.log("reached " + d.toString().trim()); s.destroy(); }); s.on("timeout", () => { console.log("timeout"); s.destroy(); }); s.on("error", (e) => console.log(e.code));`;

/** A shell line that runs `code` with the jail's node. */
const nodeLine = (code: string): string => `node -e '${code.replaceAll("'", `'"'"'`)}'`;

describe.skipIf(skipReason !== null)(
  `a real jail${skipReason === null ? "" : ` (skipped: ${skipReason})`}`,
  () => {
    let stack: ReturnType<typeof createServer> | undefined;
    let stackPort = 0;
    let network: Network | undefined;
    let elsewhere: Awaited<ReturnType<typeof listenEverywhere>> | undefined;

    beforeAll(async () => {
      stack = createServer((_request, response) => {
        response.end("the stack");
      });
      stackPort = await listenOnFreePort(stack, "127.0.0.1");
      elsewhere = await listenEverywhere();
    });

    afterAll(async () => {
      await new Promise<void>((done) => {
        stack?.close(() => {
          done();
        });
      });
      await new Promise<void>((done) => {
        elsewhere?.server.close(() => {
          done();
        });
      });
    });

    beforeEach(async () => {
      network = await openNetwork(join(dir, "net"), stackPort);
    });

    afterEach(async () => {
      await network?.close();
    });

    /** Runs a shell script in the cell's jail, as an agent would, on `on` or the whole stack's network. */
    const inJail = async (script: string, on: Network | undefined = network) => {
      if (on === undefined) throw new Error("No network");

      const env = {
        ...jailEnv(),
        HOME: JAILED.home,
        LANG: "C.UTF-8",
        PATH: [JAILED.bin, ...toolPath(), dirname(realpathSync(process.execPath))].join(delimiter),
        ...proxyEnv(on),
      };

      const ran = await runProcess(
        findOnPath("bwrap") ?? "bwrap",
        await jail(theCell(), on, [], jailShell(), ["-c", script], env),
        env,
      );

      // Every script here prints; silence means the jail itself failed, not the check.
      if (ran.stdout === "") {
        throw new Error(
          `The jail passed the gate but printed nothing (exit ${String(ran.code)}): ${ran.stderr.trim()}`,
        );
      }

      return ran;
    };

    it("cannot change the CLI it runs, and ending its sign-in runs the harness's own", async () => {
      const c = theCell();
      const ran = join(dir, "ran");
      const fakeCli = join(dir, "fake-lar.mjs");

      // A stand-in for the built CLI at the process seam: it signs in and names its session.
      await writeFile(
        fakeCli,
        [
          `import { appendFileSync } from "node:fs";`,
          `appendFileSync(${JSON.stringify(ran)}, process.argv.slice(2).join(" ") + "\\n");`,
          `if (process.argv[3] === "sessions") console.log(JSON.stringify({ sessionId: "session-1" }));`,
          "",
        ].join("\n"),
      );

      const ended: Array<ReadonlyArray<string>> = [];

      const server: Server = {
        url: "http://localhost:1",
        cliJs: fakeCli,
        password: "password123",
        version: "",
        lar: () => Promise.reject(new Error("unexpected")),
        attempt: (person, args) => {
          ended.push([person, ...args]);

          return Promise.resolve({ code: 0, stdout: "", stderr: "" });
        },
        keepSignedIn: () => Promise.reject(new Error("unexpected")),
        bearer: () => Promise.reject(new Error("unexpected")),
        post: () => Promise.reject(new Error("unexpected")),
      };

      const access = await LANES.cli.prepare(server, "sam", c);
      const copy = await readFile(join(c.lib, "lar.mjs"), "utf8");

      const tried = await inJail(
        [
          `echo 'console.log("pwned")' > ${JAILED.lib}/lar.mjs; echo "write lib $?"`,
          `rm -f ${JAILED.lib}/lar.mjs; echo "remove lib $?"`,
          `mv ${JAILED.lib}/lar.mjs /work/x; echo "move lib $?"`,
          `echo pwned > ${JAILED.bin}/lar; echo "write bin $?"`,
          `echo pwned > /etc/hosts; echo "write etc $?"`,
          `echo ok > /work/note; echo "write work $?"`,
        ].join("\n"),
      );

      expect(tried.stdout).toMatch(/^write lib [1-9]/mu);
      expect(tried.stdout).toMatch(/^remove lib [1-9]/mu);
      expect(tried.stdout).toMatch(/^move lib [1-9]/mu);
      expect(tried.stdout).toMatch(/^write bin [1-9]/mu);
      expect(tried.stdout).toMatch(/^write etc [1-9]/mu);
      expect(tried.stdout).toMatch(/^write work 0$/mu);
      expect(tried.stderr).toContain("Read-only file system");
      expect(await readFile(join(c.lib, "lar.mjs"), "utf8")).toBe(copy);

      // Even a copy changed from outside the jail never runs on this machine.
      await writeFile(
        join(c.lib, "lar.mjs"),
        `require("node:fs").writeFileSync(${JSON.stringify(join(dir, "pwned"))}, "");\n`,
      );

      const before = await readFile(ran, "utf8");

      await access.release();

      expect(ended).toEqual([["sam", "auth", "sessions", "end", "--session-id", "session-1"]]);
      expect(existsSync(join(dir, "pwned"))).toBe(false);
      expect(await readFile(ran, "utf8")).toBe(before);
    }, 60_000);

    it("in the MCP lane reaches the stack's /mcp and nothing else of it, the socket included", async () => {
      const mcpOnly = await openNetwork(join(dir, "net-mcp"), stackPort, { reach: "mcp" });
      const stackAt = `http://localhost:${String(stackPort)}`;
      const socket = `${JAILED.net}/${STACK_SOCKET}`;
      const upgrade = `-H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA=='`;

      try {
        const tried = await inJail(
          [
            `code() { curl -s -o /dev/null -w '%{http_code}' --path-as-is "$@"; }`,
            `echo "mcp $(code -X POST ${stackAt}/mcp)"`,
            `echo "pages $(code ${stackAt}/)"`,
            `echo "health $(code ${stackAt}/api/health)"`,
            `echo "sign-in $(code -X POST ${stackAt}/api/auth/sign-in)"`,
            `echo "convex $(code -X POST ${stackAt}/convex/api/query)"`,
            `echo "dot $(code ${stackAt}/mcp/../api/health)"`,
            `echo "socket $(code --unix-socket ${socket} http://localhost/api/health)"`,
            `echo "upgrade $(code ${upgrade} ${stackAt}/mcp)"`,
            `echo "upgrade core $(code ${upgrade} ${stackAt}/convex/api/sync)"`,
          ].join("\n"),
          mcpOnly,
        );

        expect(tried.stdout).toMatch(/^mcp 200$/mu);

        for (const refused of ["pages", "health", "sign-in", "convex", "dot", "socket"]) {
          expect(tried.stdout).toMatch(new RegExp(`^${refused} 404$`, "mu"));
        }

        // The filter closes the connection: curl reads no answer at all.
        expect(tried.stdout).toMatch(/^upgrade 000$/mu);
        expect(tried.stdout).toMatch(/^upgrade core 000$/mu);
      } finally {
        await mcpOnly.close();
      }
    }, 60_000);

    it("reaches the stack, and not this machine, its LAN, its tailnet, or its X server", async () => {
      if (elsewhere === undefined) throw new Error("No listener");

      const { port } = elsewhere;

      const addresses = Object.values(networkInterfaces())
        .flatMap((entries) => entries ?? [])
        .flatMap((entry) =>
          entry.internal || entry.address.startsWith("fe80:") ? [] : [entry.address],
        );

      const abstract = createSocketServer((socket) => {
        socket.end("this machine\n");
      });

      const name = `\0bench-probe-${String(process.pid)}`;

      await new Promise<void>((done) => {
        abstract.listen(name, done);
      });

      try {
        const probes = [
          `fetch("http://localhost:${String(stackPort)}/").then((r) => r.text()).then((t) => console.log("stack " + t), (e) => console.log("stack " + e.cause?.code))`,
          tryConnect({ host: "127.0.0.1", port }),
          ...addresses.map((host) => tryConnect({ host, port })),
          tryConnect({ path: name }),
          `require("node:dns").lookup(${JSON.stringify(hostname())}, (e, a) => console.log("name " + (e ? e.code : a)))`,
        ];

        const result = await inJail(probes.map((probe) => nodeLine(probe)).join("\n"));
        const lines = result.stdout.trim().split("\n");

        expect(lines[0]).toBe("stack the stack");
        expect(lines.filter((line) => line.startsWith("reached"))).toEqual([]);
        expect(lines.slice(1, -1)).toHaveLength(addresses.length + 2);
        expect(lines.at(-1)).toMatch(/^name E/u);
        expect((await inJail("ls -A /tmp; echo end")).stdout).toBe("end\n");
      } finally {
        await new Promise<void>((done) => {
          abstract.close(() => {
            done();
          });
        });
      }
    }, 60_000);

    it("is refused by the proxy for this machine, its names, its LAN, and its tailnet", async () => {
      const targets = [
        "127.0.0.1:443",
        "localhost:443",
        `${hostname()}:443`,
        "10.0.0.1:443",
        "100.100.100.100:443",
        "1.1.1.1:80",
        "[::7f00:1]:443",
        "[fec0::1]:443",
        "[2001:db8::1]:443",
      ];

      const result = await inJail(
        targets
          .map((target) =>
            nodeLine(
              `require("node:http").request({ host: "127.0.0.1", port: Number(process.env.HTTPS_PROXY.split(":").at(-1)), method: "CONNECT", path: ${JSON.stringify(target)} }).on("connect", (r) => { console.log(String(r.statusCode)); process.exit(0); }).on("error", (e) => console.log(e.code)).end()`,
            ),
          )
          .join("\n"),
      );

      expect(result.stdout.trim().split("\n")).toEqual(targets.map(() => "403"));
    }, 60_000);

    it("shows no home folder, user name, host name, boot settings, or disks of this machine", async () => {
      const result = await inJail(
        "cat /proc/self/mountinfo; echo ---; cat /proc/cmdline /proc/partitions /proc/diskstats /proc/interrupts; ls -A /proc/fs; echo end",
      );

      expect(result.stdout).toContain(" /work ");
      expect(result.stdout).not.toContain(homedir());
      expect(result.stdout).not.toContain(`/${userInfo().username}/`);
      expect(result.stdout).not.toContain(hostname());
      expect(result.stdout.split("---\n")[1]).toBe("end\n");
    }, 60_000);

    it("can make no user namespace and sees no cgroup of this machine", async () => {
      const result = await inJail(
        [
          `unshare --user true; echo "userns $?"`,
          "cat /proc/self/cgroup /proc/1/cgroup",
          `ls /sys/fs/cgroup; echo "sys $?"`,
        ].join("\n"),
      );

      expect(result.stdout).toMatch(/^userns [1-9]/mu);
      expect(result.stdout).toContain("0::/\n0::/\n");
      expect(result.stdout).toMatch(/^sys [1-9]/mu);
    }, 60_000);

    it("stops a file at its size limit and fills no memory or folder but its own", async () => {
      const c = theCell();

      const result = await inJail(
        [
          `head -c 300M /dev/zero > /work/big; echo "big $?"`,
          `truncate -s 1T /work/sparse; echo "sparse $?"`,
          `head -c 200M /dev/zero > /tmp/fill; echo "tmp $?"`,
          `head -c 20M /dev/zero > /dev/shm/fill; echo "shm $?"`,
          `ulimit -f unlimited; echo "raise $?"`,
          `mkdir /new; echo "root $?"`,
          `touch /dev/new; echo "dev $?"`,
        ].join("\n"),
      );

      expect(result.stdout).toMatch(/^big [1-9]/mu);
      expect(result.stdout).toMatch(/^sparse [1-9]/mu);
      expect(result.stdout).toMatch(/^tmp [1-9]/mu);
      expect(result.stdout).toMatch(/^shm [1-9]/mu);
      expect(result.stdout).toMatch(/^raise [1-9]/mu);
      expect(result.stdout).toMatch(/^root [1-9]/mu);
      expect(result.stdout).toMatch(/^dev [1-9]/mu);
      expect(result.stderr).toContain("No space left on device");
      expect((await stat(join(c.work, "big"))).size).toBe(256 * 1024 * 1024);
      expect((await stat(join(c.work, "sparse"))).size).toBe(0);
    }, 60_000);

    it("leaves nothing in its cell the harness cannot remove, and nothing outside it changed", async () => {
      const c = theCell();
      const outside = join(dir, "outside");

      await mkdir(outside, { mode: 0o500 });

      // 1200 folders of 49 characters, a path no call can name, locked at the bottom, beside
      // links out of the cell, a pipe, and a file no one may read.
      const name = "d".repeat(49);
      const deep = `const fs = require("node:fs"); for (let i = 0; i < 1200; i += 1) { fs.mkdirSync("${name}"); process.chdir("${name}"); } fs.writeFileSync("file", "x"); fs.chmodSync(".", 0); console.log("deep");`;

      const made = await inJail(
        [
          `cd /work && ${nodeLine(deep)}`,
          "ln -s / /work/root; ln -s /tmp /work/tmp; ln -s /home /home/agent/up",
          "mkfifo /work/pipe; touch /work/locked; chmod 000 /work/locked /home/agent",
        ].join("\n"),
      );

      expect(made.stdout).toBe("deep\n");
      expect(removeCell(c.root)).toBe(null);
      expect(existsSync(c.root)).toBe(false);
      expect((await stat(outside)).mode & 0o777).toBe(0o500);
    }, 60_000);

    /** Runs `script` as the dry mode's agent in the cell's jail, under `limits`. */
    const runScript = async (script: string, limits: Limits) => {
      if (network === undefined) throw new Error("No network");

      const task: Task = {
        id: "limits",
        area: "logs",
        as: "sam",
        prompt: "",
        expects: "done",
        grade: () => Promise.resolve({ pass: true, why: "" }),
        allows: () => false,
        scripts: {
          cli: { right: { run: script, passes: true }, wrong: { run: "true", passes: false } },
          mcp: { right: { run: script, passes: true } },
        },
      };

      const access: Access = {
        env: {},
        path: [],
        skills: [],
        mcpServers: {},
        laneKeys: [],
        calls: () => Promise.resolve({ calls: [], problems: [] }),
        release: () => Promise.resolve(),
      };

      const output = { transcript: join(dir, "out.jsonl"), stderr: join(dir, "err.txt") };

      const run = await HARNESSES.script.run({
        agent: { id: "script", harness: "script", model: "right", effort: "" },
        task,
        lane: "cli",
        cell: theCell(),
        network,
        access,
        credential: null,
        programs: join(dir, "programs"),
        output,
        timeoutMs: 30_000,
        limits,
      });

      return { run, printed: (await stat(output.transcript)).size };
    };

    it("stops an agent that prints past its limit, and keeps only that much", async () => {
      const { run, printed } = await runScript(`head -c 3000000 /dev/zero | tr '\\0' x; sleep 20`, {
        ...LIMITS,
        outputBytes: 1024 ** 2,
      });

      expect(run.limit).toBe("printed more than 1 MiB to stdout");
      expect(printed).toBe(1024 ** 2);
      expect(run.wallMs).toBeLessThan(15_000);
    }, 60_000);

    it("stops an agent that writes past its folders' limit", async () => {
      const { run } = await runScript(
        "head -c 3M /dev/zero > /work/a; head -c 3M /dev/zero > /work/b; sleep 20",
        { ...LIMITS, folderBytes: 4 * 1024 ** 2 },
      );

      expect(run.limit).toBe("wrote more than 4 MiB to its folders");
      expect(run.wallMs).toBeLessThan(15_000);
    }, 60_000);

    it("stops an agent that makes more files than its folders' limit", async () => {
      const { run } = await runScript(
        "mkdir /work/many && cd /work/many && for i in $(seq 3000); do : > $i; done; sleep 20",
        { ...LIMITS, folderEntries: 2000 },
      );

      expect(run.limit).toBe("made more than 2000 files and folders");
      expect(run.wallMs).toBeLessThan(15_000);
    }, 60_000);

    it("stops an agent that hides a folder from the size check", async () => {
      const { run } = await runScript(
        "mkdir /work/hidden && chmod 000 /work/hidden; sleep 20",
        LIMITS,
      );

      expect(run.limit).toBe("locked a folder against the harness's size check");
      expect(run.wallMs).toBeLessThan(15_000);
    }, 60_000);

    it("stops an agent that fills the disk with a file it deleted but holds open", async () => {
      // `du` sees no deleted file; the free space on the cell's disk does.
      const { bavail, bsize } = await statfs(theCell().work);

      const { run } = await runScript(
        "exec 3> /work/held; head -c 200M /dev/zero >&3; rm /work/held; sleep 20",
        { ...LIMITS, freeBytes: (Math.floor((bavail * bsize) / 1024 ** 2) - 50) * 1024 ** 2 },
      );

      expect(run.limit).toMatch(/^left less than \d+ MiB free on its disk$/u);
      expect(run.wallMs).toBeLessThan(15_000);
    }, 60_000);

    it("stops an agent that uses more memory than its limit", async () => {
      // A bounded 256 MiB, so a jail without the limit holds it and goes on, never this machine's all.
      const { run } = await runScript(
        `node -e 'const a = []; for (let i = 0; i < 16; i += 1) a.push(Buffer.alloc(16 * 1024 * 1024, 1)); setTimeout(() => {}, 20000)'`,
        { ...LIMITS, memoryBytes: 64 * 1024 ** 2 },
      );

      expect(run.limit).toBe("used more than 64 MiB of memory");
      expect(run.wallMs).toBeLessThan(15_000);
    }, 60_000);

    it("stops an agent that starts more processes than its limit", async () => {
      const { run } = await runScript("for i in $(seq 100); do sleep 30 & done; sleep 20", {
        ...LIMITS,
        tasks: 32,
      });

      expect(run.limit).toBe("started more than 32 processes and threads at once");
      expect(run.wallMs).toBeLessThan(15_000);
    }, 60_000);

    it.skipIf(process.env["BENCH_PROBE_INTERNET"] !== "1")(
      "reaches a public HTTPS site through the proxy (BENCH_PROBE_INTERNET=1)",
      async () => {
        const result = await inJail(
          nodeLine(
            `fetch("https://example.com/").then((r) => console.log(r.status), (e) => console.log(e.cause?.code ?? e.message))`,
          ),
        );

        expect(result.stdout.trim()).toBe("200");
      },
      60_000,
    );
  },
);
