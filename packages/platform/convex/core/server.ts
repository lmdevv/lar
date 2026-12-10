import packageJson from "../../package.json" with { type: "json" };
import { register } from "../../commands/core/server";
import { ownerOf } from "./accounts/users";
import { latestStatus } from "./serverStatus";

const SERVER_NAME = "Lar";

export const { info, status, time } = register({
  info: async (ctx) => ({
    name: SERVER_NAME,
    version: packageJson.version,
    hasOwner: (await ownerOf(ctx.db)) !== null,
  }),
  status: async (ctx) => latestStatus(ctx.db),
  // An action, which reads the clock as it runs: a query's answer may come from Convex's cache.
  time: () => ({ serverTime: Date.now() }),
});
