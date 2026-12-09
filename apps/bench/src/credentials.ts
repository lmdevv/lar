/**
 * The credentials the agent CLIs and the judge run with. A run takes a bench credential from the
 * environment, made for the benchmark with its own spend cap (../README.md), and never copies a
 * sign-in file unless asked to with `--personal-sign-in`.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import type { HarnessId } from "./model.ts";

/**
 * A credential for one agent CLI: a variable the agent's process gets, or, with
 * `--personal-sign-in`, this machine's sign-in file, copied into the cell's home at `at`.
 */
export type Credential =
  | { readonly kind: "variable"; readonly name: string; readonly value: string }
  | { readonly kind: "sign-in"; readonly file: string; readonly at: string };

/** An agent CLI that needs a credential. */
export type SignedHarness = Exclude<HarnessId, "script">;

/**
 * The variables each CLI takes, in the order the CLI itself prefers them when several are set,
 * so the run passes on only the one the CLI would use. Claude Code reads `ANTHROPIC_API_KEY`
 * before `CLAUDE_CODE_OAUTH_TOKEN` (the token `claude setup-token` prints); `codex exec` reads
 * `CODEX_API_KEY`.
 */
const VARIABLES: Readonly<Record<SignedHarness, ReadonlyArray<string>>> = {
  claude: ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"],
  codex: ["CODEX_API_KEY"],
};

/** Each CLI's sign-in file under this machine's home, and where its config folder in the cell's home puts it. */
const SIGN_INS: Readonly<Record<SignedHarness, string>> = {
  claude: join(".claude", ".credentials.json"),
  codex: join(".codex", "auth.json"),
};

/** Where a sign-in copy can be in a cell's home, for each CLI. */
export const SIGN_IN_FILES: ReadonlyArray<string> = Object.values(SIGN_INS);

/** The credential `harness` runs with, or what is missing when there is none. */
export const findCredential = (
  harness: SignedHarness,
  env: Readonly<Record<string, string | undefined>>,
  personal: boolean,
): Credential | { readonly missing: string } => {
  if (personal) {
    const file = join(homedir(), SIGN_INS[harness]);

    return existsSync(file)
      ? { kind: "sign-in", file, at: SIGN_INS[harness] }
      : { missing: `no sign-in file at ${file}` };
  }

  const variables = VARIABLES[harness];
  const name = variables.find((variable) => (env[variable] ?? "") !== "");
  const value = name === undefined ? undefined : env[name];

  return name === undefined || value === undefined
    ? { missing: `set ${variables.join(" or ")}` }
    : { kind: "variable", name, value };
};

/** How a run file names a credential: its variable, never its value. */
export const describeCredential = (credential: Credential): string =>
  credential.kind === "variable" ? credential.name : "personal sign-in";
