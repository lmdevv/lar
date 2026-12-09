/**
 * The verify-media stack a run grades against: its address, the CLI it built from this checkout,
 * and the sign-in it keeps for each seeded person (`.agents/skills/verify-media`). Setup and
 * graders act through these sessions, so an agent's own sign-in never touches them.
 */
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import type { Schema } from "effect";

import { inOrder } from "./in-order.ts";
import { PEOPLE } from "./model.ts";
import type { CliOutput, Person, Server } from "./model.ts";
import { decodeJson, readRelease, readSessionToken } from "./wire.ts";

/** The checkout this package lives in. */
export const repoRoot = join(import.meta.dirname, "..", "..", "..");

const PASSWORD = "password123";

/** How many `lar` processes the harness runs at once: a snapshot reading asks for dozens. */
const CLI_AT_ONCE = 12;

/**
 * Runs each call it is given once fewer than `limit` of them are running, in the order they
 * came. A call that ends hands its place to the next one waiting.
 */
const atMost = (limit: number) => {
  let running = 0;
  const waiting: Array<() => void> = [];

  return async <A>(call: () => Promise<A>): Promise<A> => {
    if (running < limit) running += 1;
    else
      await new Promise<void>((resolve) => {
        waiting.push(resolve);
      });

    try {
      return await call();
    } finally {
      const next = waiting.shift();

      if (next === undefined) running -= 1;
      else next();
    }
  };
};

/** verify-media's slug of a run name, as `verify-media.sh` makes it. */
const slug = (name: string): string =>
  name
    .toLowerCase()
    .replaceAll(/[^a-z0-9\n]/gu, "-")
    .replaceAll(/^-+|-+$/gu, "");

/** The after side's state folder of the verify-media run for this checkout. */
export const defaultStackState = (): string => {
  const tmp = process.env["TMPDIR"] ?? "";
  const run = slug(process.env["LAR_VERIFY_RUN"] ?? join(repoRoot).split("/").at(-1) ?? "");

  return join(tmp === "" ? "/tmp" : tmp, "media-verify", run, "after");
};

/** Runs a process to its end, feeding `stdin`, and answers its exit code and output. */
export const runProcess = (
  command: string,
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string>>,
  stdin = "",
): Promise<CliOutput> =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { env: { ...env } });
    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code: code ?? 1, stdout, stderr });
    });
    // A process that ends without reading its input closes the pipe under the write; its exit
    // code and output still answer.
    child.stdin.on("error", (error) => {
      if (!("code" in error && error.code === "EPIPE")) reject(error);
    });
    child.stdin.end(stdin);
  });

/** The CLI's exit code for a call that is not signed in. */
const NOT_SIGNED_IN = 3;

/** The CLI's exit code for a rate-limited call. */
const RATE_LIMITED = 8;

/** Sign-ins the boundary refuses for a moment pass after this wait (one every 5 s). */
const SIGN_IN_RETRY_MS = 6000;

const SIGN_IN_ATTEMPTS = 5;

/**
 * Signs `person` in with their password, as `lar` built at `cliJs`, into the CLI config folder
 * `config`, waiting out the sign-in boundary's rate limit.
 */
export const signIn = async (
  cliJs: string,
  url: string,
  person: Person,
  config: string,
  attempt = 1,
): Promise<void> => {
  const login = await runProcess(
    process.execPath,
    [cliJs, "auth", "login", "--server", `${url}/convex`, "--username", person],
    { PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "", XDG_CONFIG_HOME: config },
    PASSWORD,
  );

  if (login.code === 0) return;

  if (login.code !== RATE_LIMITED || attempt === SIGN_IN_ATTEMPTS) {
    throw new Error(`Could not sign ${person} in: ${login.stderr.trim()}`);
  }

  await sleep(SIGN_IN_RETRY_MS);

  return signIn(cliJs, url, person, config, attempt + 1);
};

/**
 * The stack whose state folder is `state`, failing when it is not up: no port recorded, or a
 * health check that does not answer.
 */
export const openStack = async (state: string): Promise<Server> => {
  const port = (await readFile(join(state, "port"), "utf8").catch(() => "")).trim();

  if (port === "") {
    throw new Error(
      `No verify-media stack at ${state}; start one with .agents/skills/verify-media/scripts/verify-media.sh up`,
    );
  }

  const url = `http://localhost:${port}`;
  const health = await fetch(`${url}/api/health`).then((response) => response.text());
  const cliJs = join(repoRoot, "apps/cli/dist/lar.js");
  const configOf = (person: Person): string => join(state, "cli", person);

  const limited = atMost(CLI_AT_ONCE);

  const attempt = (person: Person, args: ReadonlyArray<string>, stdin = ""): Promise<CliOutput> =>
    limited(() =>
      runProcess(
        process.execPath,
        [cliJs, ...args],
        {
          PATH: process.env["PATH"] ?? "",
          HOME: process.env["HOME"] ?? "",
          XDG_CONFIG_HOME: configOf(person),
        },
        stdin,
      ),
    );

  const succeed = async (person: Person, args: ReadonlyArray<string>): Promise<string> => {
    const output = await attempt(person, args);

    if (output.code !== 0) {
      throw new Error(
        `lar ${args.join(" ")} as ${person} exited ${String(output.code)}: ${output.stderr.trim()}`,
      );
    }

    return output.stdout;
  };

  const lar = async <A>(
    person: Person,
    args: ReadonlyArray<string>,
    schema: Schema.Decoder<A>,
  ): Promise<A> => decodeJson(schema, await succeed(person, args));

  return {
    url,
    cliJs,
    password: PASSWORD,
    version: readRelease(health),
    lar,
    attempt,
    keepSignedIn: async () => {
      const current = await Promise.all(
        PEOPLE.map((person) => attempt(person, ["auth", "sessions", "current"])),
      );

      const ended = PEOPLE.filter((_person, index) => current[index]?.code === NOT_SIGNED_IN);

      await inOrder(ended, (person) => signIn(cliJs, url, person, configOf(person)));

      return ended;
    },
    bearer: async (person) => {
      // A call first, so the CLI refreshes a session token that ran out and saves the new one.
      await succeed(person, ["auth", "sessions", "current"]);

      return readSessionToken(
        await readFile(join(configOf(person), "lar", "sessions", "default.json"), "utf8"),
      );
    },
    post: async (route, bearer, body) => {
      const response = await fetch(`${url}${route}`, {
        method: "POST",
        headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
        body,
      });

      return response.status;
    },
  };
};
