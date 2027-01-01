import { memoryKeychain } from "@lar-media/mobile-core/keychain";
import { readConnection, writeConnection, writePhoneAccount } from "@lar-media/mobile-core/records";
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

/** This app's session, which writes down what becomes of it. */
const sessionThatNotes = () => {
  const became: Array<string> = [];

  return {
    became,
    session: {
      forget: () => void became.push("forgotten"),
      letGo: () => void became.push("let go"),
    },
  };
};

/** Opens the phone's connections, with every server the app was connected to along the way. */
const launch = (phone: ReturnType<typeof phoneSignedInTo>) => {
  const connections = openConnections(phone, sessionThatNotes().session);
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
    const { became, session } = sessionThatNotes();

    writeConnection(own, linked);

    const connections = openConnections({ own, shared: memoryKeychain() }, session);

    connections.disconnect();

    expect(connections.read().connection).toBeNull();
    expect(readConnection(own)).toBeNull();
    expect(became).toEqual(["forgotten"]);
  });
});

describe("connecting to another address", () => {
  const home: ServerConnection = {
    mediaUrl: "http://192.168.1.20",
    convexUrl: "https://lar.example/convex",
    moviesUrl: "https://lar.example/movies",
  };

  it.each<[string, Partial<ServerConnection>, ReadonlyArray<string>]>([
    ["another server forgets the session and its photos", linked, ["forgotten"]],
    [
      "a server whose core is elsewhere is another one",
      { mediaUrl: "https://lar.example", convexUrl: "https://lar.example:3210" },
      ["forgotten"],
    ],
    [
      "a second address of the same server lets go of the session, and its photos wait",
      { mediaUrl: "https://lar.example" },
      ["let go"],
    ],
    ["the same address changes nothing", { mediaUrl: "http://192.168.1.20/" }, []],
  ])("%s", (_name, next, wanted) => {
    const own = memoryKeychain();
    const { became, session } = sessionThatNotes();

    writeConnection(own, home);

    const connections = openConnections({ own, shared: memoryKeychain() }, session);

    connections.connect({ ...home, ...next });
    expect(became).toEqual(wanted);
    expect(connections.read().connection).toEqual({ ...home, ...next });
  });

  it("keeps the session of a first connection", () => {
    const { became, session } = sessionThatNotes();
    const keychains = { own: memoryKeychain(), shared: memoryKeychain() };

    openConnections(keychains, session).connect(linked);
    expect(became).toEqual([]);
  });
});
