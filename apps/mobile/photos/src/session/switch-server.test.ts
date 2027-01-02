import type { ConnectResult, ServerConnection } from "@lar-media/mobile-core/server";
import { describe, expect, it } from "vitest";

import type { EntryLink } from "@/lib/entry-link";

import { agreedServer, lossBetween } from "./switch-server";

const LOSS = "2 photos won’t be uploaded.";

const home: ServerConnection = {
  mediaUrl: "http://192.168.1.20",
  convexUrl: "https://lar.example/convex",
  moviesUrl: "https://lar.example/movies",
};

const secondAddress = { ...home, mediaUrl: "https://lar.example" };

const other: ServerConnection = {
  mediaUrl: "https://other.example",
  convexUrl: "https://other.example/convex",
  moviesUrl: "https://other.example/movies",
};

const invite: EntryLink = { kind: "invite", secret: "code", server: "https://lar.example" };

const reset: EntryLink = { ...invite, kind: "reset" };

const found = (connection: ServerConnection): ConnectResult => ({ ok: true, connection });

const silent: ConnectResult = { ok: false, failure: "unreachable" };

interface Case {
  /** What is lost each time the app asks; the last counts from then on. */
  readonly losses: ReadonlyArray<string | null>;
  readonly result: ConnectResult;
  readonly link?: EntryLink;
  readonly answer?: boolean;
  /** When the app goes elsewhere by itself. */
  readonly leaves?: "finding" | "asking";
}

/** Switches as `some` says, and notes what the person is asked and when the server is. */
const switchWith = async ({ losses, result, link, answer = true, leaves }: Case) => {
  const steps: Array<string> = [];
  const left = [...losses];
  let here = true;

  const agreed = await agreedServer({
    from: home,
    link: link ?? null,
    loss: () => Promise.resolve((left.length > 1 ? left.shift() : left[0]) ?? null),
    ask: (losing) => {
      steps.push(losing === null ? "ask" : `ask: ${losing}`);
      here = leaves !== "asking";

      return Promise.resolve(answer);
    },
    find: () => {
      steps.push("find");
      here = leaves !== "finding";

      return Promise.resolve(result);
    },
    isHere: () => here,
  });

  return { steps, agreed };
};

describe("what a change of the server loses", () => {
  const sameAddress = { ...other, mediaUrl: home.mediaUrl };

  it.each<[string, ServerConnection, EntryLink | null, string | null]>([
    ["the photos that wait, at another server", other, null, LOSS],
    ["nothing at a second address of the same one", secondAddress, null, null],
    ["the photos at a second address that someone else is invited at", secondAddress, invite, LOSS],
    ["nothing at a second address where a password is reset", secondAddress, reset, null],
    ["nothing at the same address", sameAddress, null, null],
    ["nothing yet at the same address, whoever is invited there", sameAddress, invite, null],
    [
      "the photos at a second address whose core the server names otherwise",
      { ...secondAddress, convexUrl: "https://lar.example:3210" },
      null,
      LOSS,
    ],
  ])("is %s", async (_name, to, link, wanted) => {
    expect(await lossBetween(home, to, link, () => Promise.resolve(LOSS))).toBe(wanted);
  });
});

describe("switching for a link or a code", () => {
  it("asks before it finds the server when no photo waits", async () => {
    expect(await switchWith({ losses: [null], result: found(other) })).toEqual({
      steps: ["ask", "find"],
      agreed: found(other),
    });
  });

  it("says once what is lost, when it knows the server is another", async () => {
    expect(await switchWith({ losses: [LOSS], result: found(other) })).toEqual({
      steps: ["find", `ask: ${LOSS}`],
      agreed: found(other),
    });
  });

  it("says nothing of photos that a second address keeps", async () => {
    expect(await switchWith({ losses: [LOSS], result: found(secondAddress) })).toEqual({
      steps: ["find", "ask"],
      agreed: found(secondAddress),
    });
  });

  it("says that an invite at a second address loses them", async () => {
    const opened = { losses: [LOSS], link: invite, result: found(secondAddress) };

    expect((await switchWith(opened)).steps).toEqual(["find", `ask: ${LOSS}`]);
  });

  it("asks again when photos were added while it found the server", async () => {
    expect((await switchWith({ losses: [null, LOSS], result: found(other) })).steps).toEqual([
      "ask",
      "find",
      `ask: ${LOSS}`,
    ]);
  });

  it.each([null, LOSS])("stays when the person says so, with %s lost", async (loss) => {
    const { agreed } = await switchWith({ losses: [loss], result: found(other), answer: false });

    expect(agreed).toBeNull();
  });

  it("asks nothing of a server that does not answer while photos wait", async () => {
    expect(await switchWith({ losses: [LOSS], result: silent })).toEqual({
      steps: ["find"],
      agreed: silent,
    });
  });

  it("gives up once the app went elsewhere", async () => {
    const late = { losses: [LOSS], result: found(other) };

    expect(await switchWith({ ...late, leaves: "finding" })).toEqual({
      steps: ["find"],
      agreed: null,
    });
    expect((await switchWith({ ...late, leaves: "asking" })).agreed).toBeNull();
  });
});
