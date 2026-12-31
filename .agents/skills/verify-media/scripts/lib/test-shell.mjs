// How the skill's tests start Bash and the helper, so the stand-ins they put first on PATH are what
// runs. Bash takes a `bash -c` whose environment holds an SSH_* connection variable at a low SHLVL
// for a remote login and reads the system bashrc, which on NixOS sets PATH anew; BASH_ENV names a
// file every script reads first. Either one would put the real `docker` or `ssh` back in front.
// A Git hook, such as the pre-commit one that runs these tests, exports GIT_DIR and GIT_INDEX_FILE,
// and those win over `git -C`: a test's throwaway repository would be the real one.
import { spawn, spawnSync } from "node:child_process";

const LOGIN_VARIABLES = ["SSH_CONNECTION", "SSH_CLIENT", "SSH2_CLIENT", "BASH_ENV"];

/** `env` without what makes a non-interactive Bash read start-up files, or names a Git repository. */
export const shellEnv = (env = process.env) =>
  Object.fromEntries(Object.entries(env).filter(([name]) => !LOGIN_VARIABLES.includes(name) && !name.startsWith("GIT_")));

/** The arguments that make `bash` run `script`, with `args` as $1 and on, and read no start-up file. */
const bashArgs = (script, args) => ["--norc", "--noprofile", "-c", script, "test-shell", ...args];

const optionsOf = ({ env, ...options }) => ({ ...options, env: shellEnv(env) });

/** Runs a Bash script to its end, as spawnSync does. Its output is text. */
export const runBash = (script, args = [], options = {}) =>
  spawnSync("bash", bashArgs(script, args), { encoding: "utf8", ...optionsOf(options) });

/** Starts a Bash script and returns its process, as spawn does. */
export const startBash = (script, args = [], options = {}) => spawn("bash", bashArgs(script, args), optionsOf(options));

/**
 * The environment for a test of the helper with stand-ins: `bin` first on PATH, and no wait for a
 * compute slot, which a stand-in's instant work must not queue for.
 */
export const standInEnv = (bin, env = process.env) =>
  shellEnv({ ...env, PATH: `${bin}:${env.PATH}`, LAR_VERIFY_NO_COMPUTE_SLOT: "1" });
