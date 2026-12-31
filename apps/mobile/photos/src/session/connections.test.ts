import { memoryKeychain } from "@lar-media/mobile-core/keychain";
import {
  readConnection,
  sessionKeyFor,
  writeConnection,
  writePhoneAccount,
} from "@lar-media/mobile-core/records";
import type { UserId } from "@lar-media/mobile-core/records";
import type { ServerConnection } from "@lar-media/mobile-core/server";
import { closeServers, startServer } from "@lar-media/mobile-core/testing/local-server";
import { Brand } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import { openConnections } from "./connections";

const asUserId = Brand.nominal<UserId>();

const health = JSON.stringify({ status: "ok" });

/** A Lar server that answers its health check once `answers` settles, at once by default. */
const larServer = async (answers: Promise<void> = Promise.resolve()): Promise<string> => {
  const accounts = await startServer({ "/version": '"1"' });

  return startServer({
    "/api/health": async () => {
      await answers;

      return health;
    },
    "/api/client-config": JSON.stringify({ convexUrl: accounts }),
  });
};

/** A phone where another Lar app is signed in to `server`, and this one never connected. */
const phoneSignedInTo = (server: string) => {
  const own = memoryKeychain();
  const shared = memoryKeychain();

  writePhoneAccount(shared, { server, userId: asUserId("u_aiko"), grant: "dg_1" });

  return { own, shared };
};

/** The server a link names, as `discoverServer` finds it. */
const linked: ServerConnection = {
  mediaUrl: "https://other.example",
  convexUrl: "https://other.example/convex",
  moviesUrl: "https://other.example/movies",
};

/** Opens the phone's connections, with every server the app was connected to along the way. */
const launch = (phone: ReturnType<typeof phoneSignedInTo>) => {
  const connections = openConnections(phone);
  const visited: Array<string | null> = [];

  connections.subscribe(() => visited.push(connections.read().connection?.mediaUrl ?? null));

  return { connections, visited };
};

afterEach(closeServers);

describe("joining the server another Lar app signed in to", () => {
  it("connects to it, and remembers it", async () => {
    const server = await larServer();
    const phone = phoneSignedInTo(server);
    const { connections } = launch(phone);

    expect(connections.read()).toMatchObject({ connection: null, joining: true });
    await connections.join();

    expect(connections.read()).toMatchObject({ connection: { mediaUrl: server }, joining: false });
    expect(readConnection(phone.own)?.mediaUrl).toBe(server);
  });

  it("gives way to a server connected before it answers", async () => {
    const answers = Promise.withResolvers<void>();
    const phone = phoneSignedInTo(await larServer(answers.promise));
    const { connections, visited } = launch(phone);
    const joined = connections.join();

    connections.connect(linked);
    expect(connections.read()).toMatchObject({ connection: linked, joining: false });

    answers.resolve();
    await joined;

    expect(visited).toEqual([linked.mediaUrl]);
    expect(readConnection(phone.own)).toEqual(linked);
  });

  it("waits for a link's server that answers after it", async () => {
    const phone = phoneSignedInTo(await larServer());
    const { connections, visited } = launch(phone);
    const answers = Promise.withResolvers<void>();

    const opened = connections.openFirst(async () => {
      await answers.promise;
      connections.connect(linked);
    });

    await connections.join();
    expect(connections.read()).toMatchObject({ connection: null, joining: true });

    answers.resolve();
    await opened;

    expect(visited).toEqual([linked.mediaUrl]);
    expect(readConnection(phone.own)).toEqual(linked);
  });

  it("goes on when the link connects to none", async () => {
    const server = await larServer();
    const { connections, visited } = launch(phoneSignedInTo(server));

    await Promise.all([connections.openFirst(() => Promise.resolve()), connections.join()]);

    expect(visited).toEqual([server]);
  });

  it("goes on when a link that answers after it connects to none", async () => {
    const server = await larServer();
    const { connections, visited } = launch(phoneSignedInTo(server));
    const answers = Promise.withResolvers<void>();
    const opened = connections.openFirst(() => answers.promise);

    await connections.join();
    expect(connections.read()).toMatchObject({ connection: null, joining: true });

    answers.resolve();
    await opened;

    expect(visited).toEqual([server]);
    expect(connections.read().joining).toBe(false);
  });

  it("ends on Welcome when the server does not answer as one", async () => {
    const { connections } = launch(phoneSignedInTo(await startServer({})));

    await connections.join();

    expect(connections.read()).toMatchObject({ connection: null, joining: false });
  });
});

describe("disconnect", () => {
  it("forgets the server and this app's session on it", () => {
    const own = memoryKeychain();

    writeConnection(own, linked);
    own.write(sessionKeyFor(linked.mediaUrl), "tokens");
    const connections = openConnections({ own, shared: memoryKeychain() });

    connections.disconnect();

    expect(connections.read().connection).toBeNull();
    expect(readConnection(own)).toBeNull();
    expect(own.read(sessionKeyFor(linked.mediaUrl))).toBeNull();
  });
});
