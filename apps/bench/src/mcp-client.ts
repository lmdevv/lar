/**
 * The dry mode's MCP client (`mcp-client.sh`): the runner puts it among a scripted agent's tools,
 * and reads back the record of calls it writes on the agent's stderr (`readScriptCalls` in
 * `wire.ts`). No agent from a file gets it, so an agent's own MCP calls go unrecorded.
 */
import { copyFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { JAILED, jailShell } from "./jail.ts";
import type { CellDirs } from "./model.ts";

/**
 * Puts the client among the cell's tools as `mcp`, at `/opt/tools/bin`. It reaches the lane's
 * server named `lar` through `LAR_MCP_URL` and `LAR_MCP_TOKEN`, which the runner sets.
 */
export const installMcpClient = async (cell: CellDirs): Promise<void> => {
  await copyFile(join(import.meta.dirname, "mcp-client.sh"), join(cell.lib, "mcp.sh"));
  await writeFile(
    join(cell.bin, "mcp"),
    `#!${jailShell()}\nexec ${jailShell()} ${JAILED.lib}/mcp.sh "$@"\n`,
    { mode: 0o755 },
  );
};
