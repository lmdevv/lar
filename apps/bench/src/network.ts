/**
 * The jail's network. The jail has a network namespace of its own with only loopback
 * (`--unshare-net`), so it reaches nothing of this machine, the LAN, or the tailnet, and no
 * abstract socket such as an X server's. Its first process (`jail-relay.ts`) relays two loopback
 * ports to sockets served here, outside the jail:
 *
 * - the stack's port, to the stack, so `lar` reaches Lar at the address it signed in to. For a
 *   lane that reaches Lar only through `/mcp`, the socket's end here is an HTTP filter that passes
 *   on `/mcp` alone (`isMcpRequest`) and answers everything else as not found. For the judge,
 *   which reaches no part of the stack, it closes every connection;
 * - a proxy port, to an HTTPS proxy that only opens tunnels (`CONNECT`) to port 443 of public
 *   addresses: it resolves the name here and refuses loopback, private (RFC 1918), link-local,
 *   unique-local, carrier-grade NAT (`100.64.0.0/10`, the tailnet's range), and other special
 *   addresses, and of IPv6 allows only global unicast. It answers every refusal and failure the
 *   same way.
 *
 * The jail has no name server, so names resolve only through the proxy, which never reaches a
 * local or tailnet address.
 */
import { copyFile, mkdir } from "node:fs/promises";
import { lookup } from "node:dns/promises";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import type { IncomingHttpHeaders, OutgoingHttpHeaders } from "node:http";
import { BlockList, connect, createServer, isIP } from "node:net";
import type { Server, Socket } from "node:net";
import { join } from "node:path";

/** The proxy's port in the jail, or the next one when the stack has it. */
const PROXY_PORT = 3128;

/** The longest request head the proxy reads before it refuses. */
const MAX_HEAD = 8192;

/** IPv4 ranges the proxy never connects to. */
const BLOCKED_IPV4: ReadonlyArray<readonly [string, number]> = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
];

/**
 * The ranges inside IPv6 global unicast (`2000::/3`) the proxy refuses too: Teredo and 6to4,
 * which carry an IPv4 address inside, and the documentation ranges.
 */
const REFUSED_GLOBAL_IPV6: ReadonlyArray<readonly [string, number]> = [
  ["2001::", 32],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
];

const blockedIpv4 = new BlockList();

for (const [address, prefix] of BLOCKED_IPV4) blockedIpv4.addSubnet(address, prefix, "ipv4");

// IPv6 is allowed by range rather than refused by one, so a special range the lists miss, such
// as IPv4-compatible `::/96` or site-local `fec0::/10`, is refused.
const globalIpv6 = new BlockList();

globalIpv6.addSubnet("2000::", 3, "ipv6");

const refusedIpv6 = new BlockList();

for (const [address, prefix] of REFUSED_GLOBAL_IPV6) refusedIpv6.addSubnet(address, prefix, "ipv6");

/** Whether `address` is an IP address the proxy may connect to. */
export const isPublicAddress = (address: string): boolean => {
  switch (isIP(address)) {
    case 4:
      return !blockedIpv4.check(address, "ipv4");
    case 6:
      return globalIpv6.check(address, "ipv6") && !refusedIpv6.check(address, "ipv6");
    default:
      return false;
  }
};

/** Every address a name resolves to on this machine. */
type Resolve = (host: string) => Promise<ReadonlyArray<string>>;

const resolveHost: Resolve = async (host) =>
  (await lookup(host, { all: true, verbatim: true })).map((entry) => entry.address);

/** Which of the stack's paths a jail's network reaches: all of them, only `/mcp`, or none. */
export type StackReach = "all" | "mcp" | "none";

/** The methods MCP's HTTP transport uses: a message, the server's event stream, the session's end. */
const MCP_METHODS: ReadonlySet<string> = new Set(["POST", "GET", "DELETE"]);

/**
 * Whether the MCP-only stack passes a request on: a method the MCP transport uses, and a request
 * target that, as written, is `/mcp` or starts with `/mcp?`. It decodes and normalises nothing, so
 * `/%6Dcp`, `//mcp`, `/mcp/../api/health`, `/mcp/x`, and an absolute-form target are refused, as
 * the guest door's `@guest-mcp` rule refuses them.
 */
export const isMcpRequest = (method: string, target: string): boolean =>
  MCP_METHODS.has(method) && (target === "/mcp" || target.startsWith("/mcp?"));

/** Headers about one connection rather than the request, which the filter never passes on. */
const HOP_HEADERS: ReadonlySet<string> = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/** `headers` less those about one connection, and less any its `Connection` header names. */
const passedOn = (headers: IncomingHttpHeaders): OutgoingHttpHeaders => {
  const named = new Set(
    (headers.connection ?? "").split(",").map((name) => name.trim().toLowerCase()),
  );

  return Object.fromEntries(
    Object.entries(headers).filter(
      ([name, value]) => value !== undefined && !HOP_HEADERS.has(name) && !named.has(name),
    ),
  );
};

/** Whether a request asks to switch protocols, such as to a WebSocket. */
const asksUpgrade = (headers: IncomingHttpHeaders): boolean =>
  headers.upgrade !== undefined || /\bupgrade\b/iu.test(headers.connection ?? "");

/**
 * The stack's end of an MCP-only socket: an HTTP server that checks every request on every
 * connection, passes on only what `isMcpRequest` takes, to the stack as its own address
 * (`localhost:<port>`), over a connection of its own, and streams the answer back as it comes.
 * Anything else, a request that asks to switch protocols, and a `CONNECT` get no further: a
 * request is answered 404, and a connection the server cannot read as HTTP is closed.
 */
const mcpOnly = (stackPort: number, track: (socket: Socket) => void): Server => {
  const server = createHttpServer((request, response) => {
    const method = request.method ?? "";
    const target = request.url ?? "";

    if (asksUpgrade(request.headers) || !isMcpRequest(method, target)) {
      request.resume();
      response.writeHead(404, { "content-length": "0", connection: "close" });
      response.end();

      return;
    }

    const upstream = httpRequest(
      {
        host: "localhost",
        port: stackPort,
        method,
        path: target,
        headers: { ...passedOn(request.headers), host: `localhost:${String(stackPort)}` },
        // A connection of its own for each request, so a kept-alive one the stack closed is never
        // reused.
        agent: false,
      },
      (answer) => {
        response.writeHead(answer.statusCode ?? 502, passedOn(answer.headers));
        response.flushHeaders();
        answer.pipe(response);
      },
    );

    upstream.on("error", () => {
      if (response.headersSent) response.destroy();
      else response.writeHead(502, { "content-length": "0", connection: "close" }).end();
    });
    response.on("close", () => upstream.destroy());
    request.pipe(upstream);
  });

  server.on("connection", track);
  server.on("upgrade", (_request, socket: Socket) => socket.destroy());
  server.on("connect", (_request, socket: Socket) => socket.destroy());
  server.on("clientError", (_error, socket: Socket) => socket.destroy());

  return server;
};

/** The jail's network, served from this machine. */
export interface Network {
  /** The folder holding the sockets and the relay, which the jail shows read-only. */
  readonly dir: string;
  /** Which of the stack's paths it reaches. */
  readonly reach: StackReach;
  /** The stack's port, which the jail relays to the stack. */
  readonly stackPort: number;
  /** The proxy's port in the jail. */
  readonly proxyPort: number;
  readonly close: () => Promise<void>;
}

/** The relay's file name in the network folder: `.mts`, so Node runs it as a module. */
export const RELAY = "relay.mts";

/** The stack's socket in the network folder. */
export const STACK_SOCKET = "stack.sock";

/** The proxy's socket in the network folder. */
export const PROXY_SOCKET = "proxy.sock";

/** The variables that send the jail's HTTPS through the proxy and its `localhost` past it. */
export const proxyEnv = (network: Network) => {
  const proxy = `http://127.0.0.1:${String(network.proxyPort)}`;
  const direct = "localhost,127.0.0.1";

  return {
    HTTPS_PROXY: proxy,
    https_proxy: proxy,
    NO_PROXY: direct,
    no_proxy: direct,
    NODE_USE_ENV_PROXY: "1",
  };
};

const REFUSED = "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";

const refuse = (client: Socket): void => {
  if (!client.destroyed) client.end(REFUSED);
};

/** The host and port of a `CONNECT` request head, or null for any other request. */
export const connectTarget = (head: string): { host: string; port: number } | null => {
  const found = /^CONNECT (?:\[([0-9a-f:.]+)\]|([^\s:[\]]+)):(\d{1,5}) HTTP\/1\.[01]\r\n/iu.exec(
    head,
  );

  if (found === null) return null;

  const host = found[1] ?? found[2] ?? "";

  return { host, port: Number(found[3]) };
};

/** Answers one proxy connection: a tunnel to port 443 of a public address, or a refusal. */
const tunnel = (client: Socket, resolve: Resolve, track: (socket: Socket) => void): void => {
  let head = Buffer.alloc(0);

  client.on("error", () => client.destroy());

  const onData = (chunk: Buffer) => {
    head = Buffer.concat([head, chunk]);

    const end = head.indexOf("\r\n\r\n");

    if (end < 0) {
      if (head.length > MAX_HEAD) refuse(client);

      return;
    }

    client.off("data", onData);
    client.pause();

    const target = connectTarget(head.subarray(0, end + 2).toString("latin1"));
    const rest = head.subarray(end + 4);

    if (target === null || target.port !== 443) {
      refuse(client);

      return;
    }

    void open(target.host, rest);
  };

  /** Connects to the target's first address, when every address it has is public. */
  const open = async (host: string, rest: Buffer): Promise<void> => {
    const addresses =
      isIP(host) === 0 ? await resolve(host).catch((): ReadonlyArray<string> => []) : [host];

    const [address] = addresses;

    if (address === undefined || !addresses.every(isPublicAddress)) {
      refuse(client);

      return;
    }

    const upstream = connect({ host: address, port: 443 });
    let established = false;

    track(upstream);
    upstream.on("error", () => {
      if (established) client.destroy();
      else refuse(client);
    });
    upstream.once("connect", () => {
      established = true;
      client.write("HTTP/1.1 200 Connection established\r\n\r\n");
      upstream.write(rest);
      client.pipe(upstream);
      upstream.pipe(client);
      client.resume();
    });
    client.once("close", () => upstream.destroy());
  };

  client.on("data", onData);
};

const listen = (server: Server, path: string): Promise<void> =>
  new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => {
      resolve();
    });
  });

/** How a network reaches the stack, and how its proxy resolves names. */
interface NetworkOptions {
  /** The stack's paths it reaches: by default all of them. */
  readonly reach?: StackReach;
  /** How the proxy resolves a name: by default through this machine's resolver. */
  readonly resolve?: Resolve;
}

/**
 * Serves the jail's network from `dir`: the stack's socket, relayed to `localhost:<stackPort>`
 * whole or through the MCP-only filter, or closing every connection, the proxy's socket, and a
 * copy of the relay the jail runs first.
 */
export const openNetwork = async (
  dir: string,
  stackPort: number,
  { reach = "all", resolve = resolveHost }: NetworkOptions = {},
): Promise<Network> => {
  await mkdir(dir, { recursive: true });
  await copyFile(join(import.meta.dirname, "jail-relay.ts"), join(dir, RELAY));

  const open = new Set<Socket>();

  const track = (socket: Socket) => {
    open.add(socket);
    socket.once("close", () => open.delete(socket));
  };

  const stacks: Readonly<Record<StackReach, () => Server>> = {
    all: () =>
      createServer({ allowHalfOpen: true }, (client) => {
        const upstream = connect({ host: "localhost", port: stackPort, allowHalfOpen: true });

        track(client);
        track(upstream);
        client.on("error", () => upstream.destroy());
        upstream.on("error", () => client.destroy());
        client.pipe(upstream);
        upstream.pipe(client);
      }),
    mcp: () => mcpOnly(stackPort, track),
    // It reads what the client sends and drops it, so the client sees its connection end, not fail.
    none: () =>
      createServer((client) => {
        track(client);
        client.on("error", () => client.destroy());
        client.resume();
        client.end();
      }),
  };

  const stack = stacks[reach]();

  const proxy = createServer((client) => {
    track(client);
    tunnel(client, resolve, track);
  });

  await listen(stack, join(dir, STACK_SOCKET));
  await listen(proxy, join(dir, PROXY_SOCKET));

  return {
    dir,
    reach,
    stackPort,
    proxyPort: stackPort === PROXY_PORT ? PROXY_PORT + 1 : PROXY_PORT,
    close: async () => {
      for (const socket of open) socket.destroy();

      await Promise.all(
        [stack, proxy].map(
          (server) =>
            new Promise<void>((done) => {
              server.close(() => {
                done();
              });
            }),
        ),
      );
    },
  };
};
