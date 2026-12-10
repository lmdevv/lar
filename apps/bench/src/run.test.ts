import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

let dir = "";

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "bench-run-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/**
 * Runs the benchmark with `args` and a home of the test's own, against a stack folder that does
 * not exist, so a run that got past its checks would fail on the stack, never reach one.
 */
const bench = (args: ReadonlyArray<string>, env: Readonly<Record<string, string>> = {}) =>
  new Promise<{ code: number; stderr: string }>((resolve) => {
    execFile(
      process.execPath,
      [join(import.meta.dirname, "run.ts"), ...args, "--stack", join(dir, "no-stack")],
      { env: { PATH: process.env["PATH"] ?? "", HOME: join(dir, "home"), ...env } },
      (error, _stdout, stderr) => {
        resolve({ code: error === null ? 0 : Number(error.code), stderr });
      },
    );
  });

/** What a test's agent file holds besides its name and command. */
interface Fields {
  readonly signIn?: ReadonlyArray<string>;
  readonly variables?: ReadonlyArray<string>;
}

const agentFile = async (fields: Fields): Promise<string> => {
  const path = join(dir, "agent.json");

  await writeFile(
    path,
    JSON.stringify({
      name: "test-agent",
      programs: ["node"],
      signIn: [],
      variables: [],
      command: "node --version",
      ...fields,
    }),
  );

  return path;
};

describe("the benchmark's start", () => {
  it("refuses a real run with no agent file, before any stack", async () => {
    const ran = await bench([]);

    expect(ran.code).toBe(2);
    expect(ran.stderr).toContain("A real run needs --agent FILE");
  }, 30_000);

  it("names an agent file it cannot read", async () => {
    const missing = join(dir, "missing.json");
    const ran = await bench(["--agent", missing]);

    expect(ran.code).toBe(2);
    expect(ran.stderr).toContain(missing);
  }, 30_000);

  it("names a sign-in file that is missing, before any cell", async () => {
    const ran = await bench(["--agent", await agentFile({ signIn: [".agent/auth.json"] })]);

    expect(ran.code).toBe(2);
    expect(ran.stderr).toContain(
      `no cell ran: test-agent: no sign-in file at ${join(dir, "home", ".agent/auth.json")}`,
    );
  }, 30_000);

  it("names a variable that is not set, and the judge's needs too", async () => {
    const judge = join(dir, "judge.json");

    await writeFile(
      judge,
      JSON.stringify({
        name: "test-judge",
        programs: ["no-such-program"],
        signIn: [],
        variables: [],
        command: "true",
      }),
    );

    const ran = await bench([
      "--agent",
      await agentFile({ variables: ["AGENT_TOKEN"] }),
      "--judge",
      judge,
    ]);

    expect(ran.code).toBe(2);
    expect(ran.stderr).toContain("test-agent: the variable AGENT_TOKEN is not set");
    expect(ran.stderr).toContain("test-judge: the program no-such-program is not on PATH");
  }, 30_000);

  it("refuses a script family the tasks do not have", async () => {
    const ran = await bench(["--dry", "--scripts", "right,lucky"]);

    expect(ran.code).toBe(2);
    expect(ran.stderr).toMatch(/Unknown script family: lucky/u);
  }, 30_000);
});
