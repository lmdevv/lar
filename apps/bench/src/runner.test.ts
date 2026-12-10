import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, stat, statfs, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { makeCell, removeCell } from "./cell.ts";
import { GATE_STACK_PORT, jailSkipReason } from "./jail-gate.ts";
import type { Access, CellDirs, Limits, Runnable } from "./model.ts";
import { openNetwork } from "./network.ts";
import type { Network } from "./network.ts";
import { LIMITS, runAgent, signalGroup } from "./runner.ts";

/** An agent that runs `command`, with `more` of what an agent can have. */
const agent = (command: string, more: Partial<Runnable> = {}): Runnable => ({
  name: "test-agent",
  command,
  programs: [],
  signIn: [],
  variables: {},
  mcpClient: false,
  ...more,
});

describe("signalGroup", () => {
  it("stops every process of a group", async () => {
    const child = spawn("/bin/sh", ["-c", "sleep 60 & wait"], { detached: true, stdio: "ignore" });
    const closed = once(child, "close");

    signalGroup(child.pid ?? Number.NaN, "SIGKILL");

    expect(await closed).toEqual([null, "SIGKILL"]);
  });

  it("leaves a group that has already ended alone", async () => {
    const child = spawn("/bin/sh", ["-c", "exit 0"], { detached: true, stdio: "ignore" });

    await once(child, "close");

    expect(() => {
      signalGroup(child.pid ?? Number.NaN, "SIGKILL");
    }).not.toThrow();
  });
});

const skipReason = await jailSkipReason(LIMITS);

/** A plain word for a variable's value, which the tests look for where it must not be. */
const VALUE = "variable-value-word";

/** The lane's token, as the tests look for it. */
const TOKEN = "lane-token-word";

/** The command lines of this machine's processes that hold `needle`. */
const commandLinesWith = async (needle: string): Promise<ReadonlyArray<string>> => {
  const pids = (await readdir("/proc")).filter((name) => /^\d+$/u.test(name));

  const lines = await Promise.all(
    pids.map((pid) => readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "")),
  );

  return lines.filter((line) => line.includes(needle));
};

describe.skipIf(skipReason !== null)(
  `the runner in a real jail${skipReason === null ? "" : ` (skipped: ${skipReason})`}`,
  () => {
    let dir = "";
    let cell: CellDirs | undefined;
    let network: Network | undefined;

    beforeEach(async () => {
      // Under /tmp itself, never a temp folder that names this machine's user.
      dir = await mkdtemp("/tmp/bench-runner-");
      cell = await makeCell(join(dir, "cell"));
      network = await openNetwork(join(dir, "net"), GATE_STACK_PORT);
    });

    afterEach(async () => {
      await network?.close();
      removeCell(dir);
    });

    const NO_ACCESS: Access = {
      env: {},
      path: [],
      skills: [],
      mcpServers: {},
      laneKeys: [],
      calls: () => Promise.resolve({ calls: [], problems: [] }),
      release: () => Promise.resolve(),
    };

    const output = () => ({ stdout: join(dir, "out.txt"), stderr: join(dir, "err.txt") });

    /** Runs `runnable` in the cell's jail. */
    const run = async (
      runnable: Runnable,
      options: {
        readonly access?: Access;
        readonly home?: string;
        readonly timeoutMs?: number;
        readonly limits?: Limits;
      } = {},
    ) => {
      if (cell === undefined || network === undefined) throw new Error("No cell");

      return runAgent({
        agent: runnable,
        prompt: "Play the song Gazing for me.",
        cell,
        network,
        access: options.access ?? NO_ACCESS,
        home: options.home ?? join(dir, "no-home"),
        programs: join(dir, "programs"),
        output: output(),
        timeoutMs: options.timeoutMs ?? 30_000,
        limits: options.limits ?? LIMITS,
      });
    };

    it("hands the command the prompt, the lane's way in, and only the variables it names", async () => {
      const skill = join(dir, "skills", "lar");

      await mkdir(skill, { recursive: true });
      await writeFile(join(skill, "SKILL.md"), "# lar\n");
      process.env["BENCH_SESSION_ONLY"] = "this session's own";

      try {
        const ran = await run(
          agent(
            [
              `echo "prompt: $BENCH_PROMPT"`,
              `echo "home: $HOME"`,
              `echo "in: $PWD"`,
              `echo "mcp: $LAR_MCP_URL"`,
              `[ "$LAR_MCP_TOKEN" = ${TOKEN} ] && echo "token: yes"`,
              `[ "$AGENT_TOKEN" = ${VALUE} ] && echo "variable: yes"`,
              `echo "session: \${BENCH_SESSION_ONLY:-unset}"`,
              `echo "skill: $(cat /work/.agents/skills/lar/SKILL.md)"`,
            ].join("\n"),
            { variables: { AGENT_TOKEN: VALUE } },
          ),
          {
            access: {
              ...NO_ACCESS,
              skills: [skill],
              mcpServers: { lar: { url: "http://localhost:40773/mcp", bearer: TOKEN } },
            },
          },
        );

        expect(ran).toMatchObject({ exit: 0, timedOut: false, notRun: null, limit: null });
        expect(ran.answer).toBe(
          [
            "prompt: Play the song Gazing for me.",
            "home: /home/agent",
            "in: /work",
            "mcp: http://localhost:40773/mcp",
            "token: yes",
            "variable: yes",
            "session: unset",
            "skill: # lar",
          ].join("\n"),
        );
      } finally {
        delete process.env["BENCH_SESSION_ONLY"];
      }
    }, 60_000);

    it("keeps a variable's value and the lane's token off every command line and out of what it reports", async () => {
      let seen: ReadonlyArray<string> = ["not read"];

      const running = run(agent("sleep 3; echo done", { variables: { AGENT_TOKEN: VALUE } }), {
        access: {
          ...NO_ACCESS,
          mcpServers: { lar: { url: "http://localhost:40773/mcp", bearer: TOKEN } },
        },
      });

      await new Promise((done) => setTimeout(done, 1500));
      seen = [...(await commandLinesWith(VALUE)), ...(await commandLinesWith(TOKEN))];

      const ran = await running;

      expect(seen).toEqual([]);
      expect(ran.answer).toBe("done");
      expect(JSON.stringify(ran)).not.toContain(VALUE);
      expect(await readFile(output().stderr, "utf8")).not.toContain(VALUE);
    }, 60_000);

    it("hands bash the command as written, with nothing in braces expanded before it", async () => {
      const ran = await run(
        agent(`words=(a b); mine=bash; printf '[%s]' "\${words[@]}" "\${mine}" "\${BENCH_PROMPT}"`),
      );

      expect(ran.answer).toBe("[a][b][bash][Play the song Gazing for me.]");
      expect(await readFile(join(dir, "err.txt"), "utf8")).toBe("");
    }, 60_000);

    it("answers what the command printed on stdout and keeps stderr as its log", async () => {
      const ran = await run(agent("echo working >&2; echo 'Gazing is playing.'"));

      expect(ran.answer).toBe("Gazing is playing.");
      expect(ran.notRun).toBeNull();
      expect(await readFile(output().stderr, "utf8")).toBe("working\n");
    }, 60_000);

    it("records an agent that exits otherwise as not run, with the last lines of its stderr", async () => {
      const ran = await run(
        agent("echo partial; echo one >&2; echo two >&2; echo 'rate limited' >&2; exit 3"),
      );

      expect(ran).toMatchObject({ exit: 3, timedOut: false, limit: null });
      expect(ran.notRun).toBe("exited 3: one two rate limited");
    }, 60_000);

    it("takes the last lines of stdout when an agent that exits otherwise printed no stderr", async () => {
      const ran = await run(agent("echo 'Not logged in · Please run /login'; exit 1"));

      expect(ran.notRun).toBe("exited 1: Not logged in · Please run /login");
    }, 60_000);

    it("records an agent that ran out of time as timed out, not as not run", async () => {
      const ran = await run(agent("echo started; sleep 30"), { timeoutMs: 2000 });

      expect(ran).toMatchObject({ timedOut: true, notRun: null, limit: null });
      expect(ran.wallMs).toBeLessThan(15_000);
    }, 60_000);

    it("copies each sign-in file into the cell's home, readable by its owner alone", async () => {
      const home = join(dir, "home");

      await mkdir(join(home, ".claude"), { recursive: true });
      await writeFile(join(home, ".claude", ".credentials.json"), "a sign-in");

      const ran = await run(
        agent(
          `stat -c %a "$HOME/.claude/.credentials.json"; cat "$HOME/.claude/.credentials.json"`,
          { signIn: [".claude/.credentials.json"] },
        ),
        { home },
      );

      expect(ran.answer).toBe("600\na sign-in");
    }, 60_000);

    it("shows a sign-in file under .config where the jail shows the cell's config folder", async () => {
      const home = join(dir, "home");

      await mkdir(join(home, ".config", "agent"), { recursive: true });
      await writeFile(join(home, ".config", "agent", "token.json"), "a sign-in");

      const ran = await run(
        agent(`stat -c %a "$HOME/.config/agent/token.json"; cat "$HOME/.config/agent/token.json"`, {
          signIn: [".config/agent/token.json"],
        }),
        { home },
      );

      expect(ran.answer).toBe("600\na sign-in");
    }, 60_000);

    it("stages each program on PATH by name, a folder's helpers beside it, at a path naming no one", async () => {
      const release = join(dir, "release");

      await mkdir(release);
      await writeFile(join(release, "tool-2.0"), "#!/bin/sh\necho tool ran\n", { mode: 0o755 });
      await writeFile(join(release, "tool-helper"), "#!/bin/sh\n", { mode: 0o755 });

      const ran = await run(
        agent(
          `tool; ls "$(dirname "$(command -v tool)")"; grep -c "${release}" /proc/self/mountinfo || true`,
          {
            programs: [
              {
                name: "tool",
                files: [
                  { from: join(release, "tool-2.0"), as: "tool-2.0" },
                  { from: join(release, "tool-helper"), as: "tool-helper" },
                  { from: join(release, "tool-2.0"), as: "tool" },
                ],
              },
            ],
          },
        ),
      );

      expect(ran.answer).toBe("tool ran\ntool\ntool-2.0\ntool-helper\n0");
    }, 60_000);

    it("gives a scripted agent the dry mode's MCP client and its record of calls, and others neither", async () => {
      const access: Access = {
        ...NO_ACCESS,
        mcpServers: { lar: { url: "http://localhost:40773/mcp", bearer: TOKEN } },
      };

      const scripted = await run(agent("command -v mcp", { mcpClient: true }), { access });
      const other = await run(agent("command -v mcp || echo none"), { access });

      expect(scripted.answer).toBe("/opt/tools/bin/mcp");
      expect(scripted.mcpCalls).toEqual([]);
      expect(other.answer).toBe("none");
      expect(other.mcpCalls).toBeNull();
    }, 60_000);

    /** Runs `script` as an agent in the cell's jail, under `limits`. */
    const runScript = async (script: string, limits: Limits) => {
      const ran = await run(agent(script), { limits });

      return { run: ran, printed: (await stat(output().stdout)).size };
    };

    it("stops an agent that prints past its limit, and keeps only that much", async () => {
      const { run: ran, printed } = await runScript(
        `head -c 3000000 /dev/zero | tr '\\0' x; sleep 20`,
        { ...LIMITS, outputBytes: 1024 ** 2 },
      );

      expect(ran.limit).toBe("printed more than 1 MiB to stdout");
      expect(printed).toBe(1024 ** 2);
      expect(ran.wallMs).toBeLessThan(15_000);
    }, 60_000);

    it("stops an agent that writes past its folders' limit", async () => {
      const { run: ran } = await runScript(
        "head -c 3M /dev/zero > /work/a; head -c 3M /dev/zero > /work/b; sleep 20",
        { ...LIMITS, folderBytes: 4 * 1024 ** 2 },
      );

      expect(ran.limit).toBe("wrote more than 4 MiB to its folders");
      expect(ran.wallMs).toBeLessThan(15_000);
    }, 60_000);

    it("stops an agent that makes more files than its folders' limit", async () => {
      const { run: ran } = await runScript(
        "mkdir /work/many && cd /work/many && for i in $(seq 3000); do : > $i; done; sleep 20",
        { ...LIMITS, folderEntries: 2000 },
      );

      expect(ran.limit).toBe("made more than 2000 files and folders");
      expect(ran.wallMs).toBeLessThan(15_000);
    }, 60_000);

    it("stops an agent that hides a folder from the size check", async () => {
      const { run: ran } = await runScript(
        "mkdir /work/hidden && chmod 000 /work/hidden; sleep 20",
        LIMITS,
      );

      expect(ran.limit).toBe("locked a folder against the harness's size check");
      expect(ran.wallMs).toBeLessThan(15_000);
    }, 60_000);

    it("stops an agent that fills the disk with a file it deleted but holds open", async () => {
      if (cell === undefined) throw new Error("No cell");

      // `du` sees no deleted file; the free space on the cell's disk does.
      const { bavail, bsize } = await statfs(cell.work);

      const { run: ran } = await runScript(
        "exec 3> /work/held; head -c 200M /dev/zero >&3; rm /work/held; sleep 20",
        { ...LIMITS, freeBytes: (Math.floor((bavail * bsize) / 1024 ** 2) - 50) * 1024 ** 2 },
      );

      expect(ran.limit).toMatch(/^left less than \d+ MiB free on its disk$/u);
      expect(ran.wallMs).toBeLessThan(15_000);
    }, 60_000);

    it("stops an agent that uses more memory than its limit", async () => {
      // A bounded 256 MiB, so a jail without the limit holds it and goes on, never this machine's all.
      const { run: ran } = await runScript(
        `node -e 'const a = []; for (let i = 0; i < 16; i += 1) a.push(Buffer.alloc(16 * 1024 * 1024, 1)); setTimeout(() => {}, 20000)'`,
        { ...LIMITS, memoryBytes: 64 * 1024 ** 2 },
      );

      expect(ran.limit).toBe("used more than 64 MiB of memory");
      expect(ran.wallMs).toBeLessThan(15_000);
    }, 60_000);

    it("stops an agent that starts more processes than its limit", async () => {
      const { run: ran } = await runScript("for i in $(seq 100); do sleep 30 & done; sleep 20", {
        ...LIMITS,
        tasks: 32,
      });

      expect(ran.limit).toBe("started more than 32 processes and threads at once");
      expect(ran.wallMs).toBeLessThan(15_000);
    }, 60_000);
  },
);
