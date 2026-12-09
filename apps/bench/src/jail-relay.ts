/**
 * The jail's first process. The jail has a network of its own with only loopback, so this listens
 * on loopback ports and relays each connection to a socket the harness serves outside the jail
 * (`network.ts`), then runs the agent's command and exits with its status. The harness copies
 * this file alone into the jail, so it imports only Node's own modules.
 *
 *   node relay.mts <port>=<socket>... -- <command> [args...]
 */
import { spawn } from "node:child_process";
import { constants } from "node:os";
import { connect, createServer } from "node:net";
import { fileURLToPath } from "node:url";

/** A loopback port in the jail and the socket outside it that its connections go to. */
interface Route {
  readonly port: number;
  readonly socket: string;
}

/** The relay's arguments for `routes` and the command it runs. */
export const relayArgs = (
  routes: ReadonlyArray<Route>,
  command: string,
  args: ReadonlyArray<string>,
): ReadonlyArray<string> => [
  ...routes.map((route) => `${String(route.port)}=${route.socket}`),
  "--",
  command,
  ...args,
];

const HALF_OPEN = { allowHalfOpen: true };

const listen = (route: Route): Promise<void> =>
  new Promise((resolve, reject) => {
    const server = createServer(HALF_OPEN, (client) => {
      const upstream = connect({ path: route.socket, ...HALF_OPEN });

      client.on("error", () => upstream.destroy());
      upstream.on("error", () => client.destroy());
      // `pipe` without `end: false` reads `process.stdout` to check the destination, and opening
      // it makes the stdout the agent's command shares non-blocking. Ends are passed on by hand.
      client.pipe(upstream, { end: false });
      upstream.pipe(client, { end: false });
      client.on("end", () => upstream.end());
      upstream.on("end", () => client.end());
    });

    server.once("error", reject);
    server.listen(route.port, "127.0.0.1", () => {
      resolve();
    });
  });

const main = async (argv: ReadonlyArray<string>): Promise<void> => {
  const split = argv.indexOf("--");

  const routes = argv.slice(0, split).map((route) => {
    const [port = "", socket = ""] = route.split("=");

    return { port: Number(port), socket };
  });

  const [command, ...args] = argv.slice(split + 1);

  if (split < 0 || command === undefined) {
    throw new Error("usage: relay <port>=<socket>... -- <command> [args...]");
  }

  await Promise.all(routes.map(listen));

  const child = spawn(command, args, { stdio: "inherit" });

  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
    process.on(signal, () => child.kill(signal));
  }

  child.on("error", (error) => {
    process.stderr.write(`relay: could not start ${command}: ${error.message}\n`);
    process.exit(127);
  });
  child.on("exit", (code, signal) => {
    process.exit(code ?? 128 + (signal === null ? 0 : constants.signals[signal]));
  });
};

if (process.argv[1] === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
