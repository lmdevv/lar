import { createServer } from "node:http";
import type { RequestListener } from "node:http";
import { connect } from "node:net";

import { Duration } from "effect";
import { expect, it, onTestFinished } from "vitest";

import { freePort } from "../testing/core-host.ts";
import { createNodeServer } from "./http-server.ts";
import { liftRequestTime, limitRequestTime } from "./request-time.ts";

/** What a client hears that says a body of 10 bytes comes, and sends 1 of them until it is told. */
const heardBy = async (path: string, answered: Promise<void> = new Promise(() => undefined)) => {
  const server = limitRequestTime(createServer({ requestTimeout: 0 }), Duration.millis(50));
  const port = await freePort();

  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });

  server.on("request", (incoming, response) => {
    if (incoming.url === "/lifted") liftRequestTime(incoming);

    incoming.resume().on("end", () => {
      response.end("whole");
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(port, "127.0.0.1", resolve);
  });

  const socket = connect(port, "127.0.0.1");
  let heard = "";

  socket.on("data", (part) => {
    heard += part.toString("latin1");
  });
  socket.write(
    `POST ${path} HTTP/1.1\r\nHost: x\r\nContent-Length: 10\r\nConnection: close\r\n\r\n1`,
  );
  void answered.then(() => socket.write("234567890"));

  await new Promise((resolve) => {
    socket.on("close", resolve);
  });

  return heard;
};

it("ends a request whose body takes too long, unless its route lifts the limit", async () => {
  const heard = await heardBy("/");

  expect(heard).toMatch(/^HTTP\/1\.1 408 /u);

  // The rest comes long after the limit would have ended it.
  const later = new Promise<void>((resolve) => {
    setTimeout(resolve, 200);
  });

  expect(await heardBy("/lifted", later)).toMatch(/^HTTP\/1\.1 200 OK[^]*whole/u);
});

it("keeps Node's limit on headers, which has none without one on the whole request", () => {
  expect(createNodeServer()).toMatchObject({ requestTimeout: 0, headersTimeout: 60_000 });
});

/** A connection to a server whose requests get 50 ms, and what `answer` does with one. */
const connected = async (answer: RequestListener) => {
  const server = limitRequestTime(createServer({ requestTimeout: 0 }, answer), Duration.millis(50));
  const port = await freePort();

  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });

  await new Promise<void>((resolve) => {
    server.listen(port, "127.0.0.1", resolve);
  });

  const socket = connect(port, "127.0.0.1");
  const heard: Array<string> = [];

  socket.on("data", (part) => heard.push(part.toString("latin1").split("\r\n")[0] ?? ""));
  socket.on("end", () => heard.push("end"));
  socket.on("error", () => heard.push("error"));

  const closed = new Promise((resolve) => {
    socket.on("close", resolve);
  });

  return { socket, heard, closed };
};

it.each([
  ["read", true],
  ["left unread", false],
])("leaves a request alone whose body arrived and is %s", async (_, isRead) => {
  const { socket, heard, closed } = await connected((incoming, response) => {
    if (isRead) incoming.resume();

    setTimeout(() => response.end("whole"), 200);
  });

  socket.write("POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 1\r\nConnection: close\r\n\r\n1");
  await closed;
  expect(heard).toEqual(["HTTP/1.1 200 OK", "end"]);
});

it("lets a client read that it was too late, and then closes a connection it keeps open", async () => {
  // Nobody reads the body, so its bytes lie there when the connection closes.
  const { socket, heard, closed } = await connected(() => undefined);

  socket.write("POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 90000000\r\n\r\n");
  socket.write(Buffer.alloc(80_000_000));
  await closed;
  expect(heard.slice(0, 2)).toEqual(["HTTP/1.1 408 Request Timeout", "end"]);
});
