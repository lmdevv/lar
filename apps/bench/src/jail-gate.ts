/**
 * Whether this machine can run the jail, for the tests that start a real one: the run's own check
 * (`jailProblem`), which starts that jail and reads what it prints.
 */
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";

import { removeCell } from "./cell.ts";
import { jailProblem } from "./jail.ts";
import type { Limits } from "./model.ts";
import { openNetwork } from "./network.ts";

/** A port an unprivileged user may take, for the relay's stack port inside the jail. */
export const GATE_STACK_PORT = 40_773;

/** Why this machine cannot run the jail held to `limits`, or null when it can. */
export const jailSkipReason = async (limits: Limits): Promise<string | null> => {
  const root = await mkdtemp("/tmp/bench-gate-");
  const network = await openNetwork(join(root, "net"), GATE_STACK_PORT);

  try {
    return await jailProblem(join(root, "cell"), network, limits);
  } finally {
    await network.close();
    removeCell(root);
  }
};
