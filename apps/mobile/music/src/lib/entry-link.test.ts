import { Unauthenticated } from "@media/contracts/errors";
import { Brand } from "effect";
import { describe, expect, it } from "vitest";

import { entryLinkStep, entryPath, linkIsFor, parseEntryLink } from "./entry-link";
import type { EntryLinkStep } from "./entry-link";
import type { Me } from "./models";
import { sessionPhase, settle } from "./session-phase";
import type { PhaseInputs, SettledPhase } from "./session-phase";

describe("parseEntryLink", () => {
  it("reads the app's own links, which name no server unless asked", () => {
    expect(parseEntryLink("music://invite/mi_abc.23xyz9k")).toEqual({
      kind: "invite",
      secret: "mi_abc.23xyz9k",
      server: null,
    });
    expect(parseEntryLink("music:///reset/mr_tok.en-1/")).toEqual({
      kind: "reset",
      secret: "mr_tok.en-1",
      server: null,
    });
    expect(parseEntryLink("music://invite/abc?server=http%3A%2F%2F100.94.55.81%3A8091")).toEqual({
      kind: "invite",
      secret: "abc",
      server: "http://100.94.55.81:8091",
    });
  });

  it("reads a route path as the connected server's link", () => {
    expect(parseEntryLink("/invite/abc")).toEqual({ kind: "invite", secret: "abc", server: null });
  });

  it("reads the account client's links, the code after #, with or without a scheme", () => {
    expect(parseEntryLink(" http://100.94.55.81:8091/invite#mi_abc.23xyz9k ")).toEqual({
      kind: "invite",
      secret: "mi_abc.23xyz9k",
      server: "http://100.94.55.81:8091",
    });
    expect(parseEntryLink("music.example/reset#mr_tok.x")).toEqual({
      kind: "reset",
      secret: "mr_tok.x",
      server: "music.example",
    });
    expect(parseEntryLink("https://home.example/media/invite/#abc")).toMatchObject({
      server: "https://home.example/media",
    });
  });

  it("refuses old path links, as the account client does", () => {
    expect(parseEntryLink("http://100.94.55.81:8091/invite/abc23xyz9k")).toBeNull();
  });

  it("is not fooled by other links or bad codes", () => {
    expect(parseEntryLink("https://music.example")).toBeNull();
    expect(parseEntryLink("https://music.example/albums/abc")).toBeNull();
    expect(parseEntryLink("music://playlist/abc")).toBeNull();
    expect(parseEntryLink("music://jam/k3j9x")).toBeNull();
    expect(parseEntryLink("music://invite/a%2Fb")).toBeNull();
    expect(parseEntryLink("music://invite/%E0%A4%A")).toBeNull();
    expect(parseEntryLink("ftp://music.example/invite#abc")).toBeNull();
  });
});

describe("entryPath", () => {
  it("opens the link's screen", () => {
    expect(entryPath({ kind: "reset", secret: "tok", server: null })).toBe("/reset/tok");
    expect(entryPath({ kind: "invite", secret: "mi_a.b", server: null })).toBe("/invite/mi_a.b");
  });
});

describe("linkIsFor", () => {
  const home = "http://100.94.55.81:8091";

  it("takes a link without a server as the connected one's", () => {
    expect(linkIsFor({ kind: "invite", secret: "a", server: null }, home)).toBe(true);
  });

  it("matches the server a link names, with or without its scheme", () => {
    expect(linkIsFor({ kind: "invite", secret: "a", server: "100.94.55.81:8091" }, home)).toBe(
      true,
    );
    expect(linkIsFor({ kind: "invite", secret: "a", server: home }, home)).toBe(true);
    expect(linkIsFor({ kind: "invite", secret: "a", server: "music.example" }, home)).toBe(false);
  });
});

const aiko: Me = {
  userId: Brand.nominal<Me["userId"]>()("aiko"),
  username: "aiko",
  displayName: null,
  role: "member",
  sessionId: Brand.nominal<Me["sessionId"]>()("s1"),
  kind: "password",
  scopes: ["account", "music:read", "music:play"],
  device: null,
};

const signedIn: PhaseInputs = {
  connected: true,
  silent: false,
  hasDownloads: false,
  auth: "signedIn",
  launch: "done",
  signingIn: false,
  hasOwner: true,
  me: aiko,
  saved: false,
  refused: false,
  person: { userId: aiko.userId, username: "aiko" },
  progress: "none",
};

const saved: PhaseInputs = { ...signedIn, saved: true };

const unheard: PhaseInputs = { ...signedIn, hasOwner: undefined, me: undefined };

const refused: PhaseInputs = {
  ...signedIn,
  me: new Unauthenticated({ message: "Session ended" }),
  refused: true,
};

const signedOut: PhaseInputs = { ...signedIn, auth: "signedOut", me: undefined };

/** The step a waiting link takes at each moment of a launch, its phase settling as on screen. */
const stepsThrough = (
  moments: ReadonlyArray<readonly [PhaseInputs, waitedOut: boolean]>,
): ReadonlyArray<EntryLinkStep> => {
  const steps: Array<EntryLinkStep> = [];
  let shown: SettledPhase | null = null;

  for (const [inputs, waitedOut] of moments) {
    shown = settle(sessionPhase(inputs), shown);
    steps.push(entryLinkStep(shown, waitedOut));
  }

  return steps;
};

describe("entryLinkStep", () => {
  it("waits through a saved answer, then is dropped as already signed in by the server's", () => {
    expect(
      stepsThrough([
        [saved, false],
        [signedIn, false],
      ]),
    ).toEqual(["wait", "alreadySignedIn"]);
  });

  it("waits through a saved answer, then opens once the server signs the session out", () => {
    expect(
      stepsThrough([
        [saved, false],
        [refused, false],
        [signedOut, false],
      ]),
    ).toEqual(["wait", "wait", "open"]);
  });

  it("gives up on a silent server only once the link has waited its time", () => {
    const silent = { ...saved, silent: true };

    expect(
      stepsThrough([
        [saved, false],
        [silent, false],
        [silent, true],
      ]),
    ).toEqual(["wait", "wait", "unanswered"]);
    expect(stepsThrough([[{ ...silent, hasDownloads: true }, true]])).toEqual(["unanswered"]);
  });

  it("decides the same way with no saved answer", () => {
    expect(
      stepsThrough([
        [unheard, false],
        [signedIn, false],
      ]),
    ).toEqual(["wait", "alreadySignedIn"]);
    expect(
      stepsThrough([
        [unheard, false],
        [signedOut, false],
      ]),
    ).toEqual(["wait", "open"]);
    expect(
      stepsThrough([
        [unheard, false],
        [unheard, true],
      ]),
    ).toEqual(["wait", "unanswered"]);
  });

  it("follows the server's answer however long the link waited", () => {
    expect(stepsThrough([[signedIn, true]])).toEqual(["alreadySignedIn"]);
    expect(stepsThrough([[signedOut, true]])).toEqual(["open"]);
  });

  it("drops a link a server without an owner has nothing to open for", () => {
    expect(stepsThrough([[{ ...signedOut, hasOwner: false }, false]])).toEqual(["drop"]);
  });
});
