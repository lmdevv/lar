/**
 * The ways in to Lar an agent gets. Each lane signs the task's person in its own way and hands
 * the harness an `Access`; the harness turns it into its agent's flags.
 */
import { realpathSync } from "node:fs";
import { copyFile, cp, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

import { readUntrusted } from "./cell.ts";
import { JAILED } from "./jail.ts";
import type { Access, CallLog, CellDirs, Lane, LaneId, Person, Server } from "./model.ts";
import { repoRoot, runProcess, signIn } from "./stack.ts";
import { readCalls, readSessionId } from "./wire.ts";

/** The CLI's exit code for a session, or anything else, that does not exist. */
const NOT_FOUND = 5;

/** The largest call log the harness reads. */
const MAX_LOG_BYTES = 1024 * 1024;

/**
 * `lar` for the agent: runs the copied CLI in the same process and appends each call's arguments
 * and exit code to the cell's log, both at the paths the jail shows them. CommonJS, since a file
 * without an extension outside any package loads as CommonJS; the CLI itself is ESM, loaded with
 * `import()`.
 */
const wrapper = (cli: string, log: string): string =>
  [
    `#!${realpathSync(process.execPath)}`,
    `const { appendFileSync } = require("node:fs");`,
    `const argv = process.argv.slice(2);`,
    `process.on("exit", (exit) => appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv, exit }) + "\\n"));`,
    `import(${JSON.stringify(cli)});`,
    "",
  ].join("\n");

/** The calls in the cell's log, read without following links; a log the harness cannot trust is a problem. */
const readCallLog = async (path: string): Promise<CallLog> => {
  const log = await readUntrusted(path, MAX_LOG_BYTES);

  return "text" in log
    ? readCalls(log.text)
    : { calls: [], problems: [`The call log was not read: ${log.problem}`] };
};

/**
 * The CLI and its skill, as a person installs them: `lar` on `PATH`, built from this checkout,
 * signed in once with the person's password into a config folder of the cell's own. A saved
 * session, not `LAR_CORE_API_KEY`: with a key the CLI signs in again on every call, and the
 * sign-in boundary's rate limit would refuse the agent.
 *
 * The harness runs its own CLI against the cell only before the agent starts. Afterwards it reads
 * only the call log, and it ends the agent's session through verify-media's own sign-in for the
 * person, by the session's id, so nothing the agent left in the cell runs on this machine.
 */
const cli: Lane = {
  id: "cli",
  prepare: async (server: Server, person: Person, cell: CellDirs): Promise<Access> => {
    await copyFile(server.cliJs, join(cell.lib, "lar.mjs"));
    await writeFile(
      join(cell.bin, "lar"),
      wrapper(`${JAILED.lib}/lar.mjs`, `${JAILED.log}/calls.ndjson`),
      { mode: 0o755 },
    );
    await writeFile(join(cell.log, "calls.ndjson"), "");

    await signIn(server.cliJs, server.url, person, cell.config);

    const current = await runProcess(
      process.execPath,
      [server.cliJs, "auth", "sessions", "current"],
      { PATH: process.env["PATH"] ?? "", XDG_CONFIG_HOME: cell.config },
    );

    if (current.code !== 0) {
      throw new Error(`Could not read ${person}'s new session: ${current.stderr.trim()}`);
    }

    const sessionId = readSessionId(current.stdout);

    return {
      env: { XDG_CONFIG_HOME: JAILED.config },
      path: [JAILED.bin],
      skills: [join(repoRoot, "apps/cli/skills/lar")],
      mcpServers: {},
      calls: () => readCallLog(join(cell.log, "calls.ndjson")),
      release: async () => {
        const ended = await server.attempt(person, [
          "auth",
          "sessions",
          "end",
          "--session-id",
          sessionId,
        ]);

        // An agent that signed itself out left no session to end.
        if (ended.code !== 0 && ended.code !== NOT_FOUND) {
          throw new Error(`Could not end ${person}'s session: ${ended.stderr.trim()}`);
        }
      },
    };
  },
};

/** Every lane, by id. */
export const LANES: Readonly<Record<LaneId, Lane>> = { cli };

/** Copies each skill folder into `dir`, under its own name. */
export const installSkills = async (skills: ReadonlyArray<string>, dir: string): Promise<void> => {
  await Promise.all(
    skills.map((skill) => cp(skill, join(dir, basename(skill)), { recursive: true })),
  );
};
