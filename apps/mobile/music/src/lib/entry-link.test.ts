import { Expired, InvalidArgs, NotFound, Unauthenticated } from "@lar-media/contracts/errors";
import { waitFor } from "@lar-media/mobile-core/link-wait";
import type { LinkWait } from "@lar-media/mobile-core/link-wait";
import { TransportError } from "@lar-media/sdk/effect";
import type { QueryState } from "@lar-media/sdk/react";
import { Brand } from "effect";
import { describe, expect, it } from "vitest";

import { entryLinkStep, entryPath, linkIsFor, parseEntryLink, signedInChoice } from "./entry-link";
import type { EntryLinkStep } from "./entry-link";
import type { InviteOffer, Me } from "./models";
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
  retryMe: () => undefined,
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

/**
 * A moment of a launch: what the server has said so far, the link's `LINK_WAIT_MS` running out,
 * another link opening, or the signed-in person agreeing to sign out for the link.
 */
type Moment =
  | { readonly inputs: PhaseInputs }
  | { readonly waitedOut: true }
  | { readonly opened: string }
  | { readonly agreed: true };

const on = (inputs: PhaseInputs): Moment => ({ inputs });

const WAITED_OUT: Moment = { waitedOut: true };

const opened = (link: string): Moment => ({ opened: link });

const AGREED: Moment = { agreed: true };

/**
 * The step a waiting link takes at each moment of a launch, starting as link `a`, its phase
 * settling as on screen, keeping what `OpenEntryLink` keeps: the wait for the link on show
 * (`waitFor`), that the person was told, and that they agreed to sign out for it.
 */
const stepsThrough = (moments: ReadonlyArray<Moment>): ReadonlyArray<string> => {
  const steps: Array<string> = [];
  let link = "a";
  let shown: SettledPhase | null = null;
  let kept: LinkWait<string> | null = null;
  let agreed: string | null = null;

  for (const moment of moments) {
    if ("inputs" in moment) shown = settle(sessionPhase(moment.inputs), shown);

    if ("opened" in moment) link = moment.opened;

    if ("waitedOut" in moment) kept = { ...waitFor(kept, link), waitedOut: true };

    if ("agreed" in moment) agreed = link;

    const wait: LinkWait<string> = waitFor(kept, link);
    const step: EntryLinkStep = entryLinkStep(shown, wait, agreed === link);

    if (step === "tell") kept = { ...wait, told: true };

    steps.push(`${link}:${step}`);
  }

  return steps;
};

describe("entryLinkStep", () => {
  it("waits through a saved answer, then asks the person the server says is signed in", () => {
    expect(stepsThrough([on(saved), on(signedIn)])).toEqual(["a:wait", "a:signedIn"]);
  });

  it("waits through a saved answer, then opens once the server signs the session out", () => {
    expect(stepsThrough([on(saved), on(refused), on(signedOut)])).toEqual([
      "a:wait",
      "a:wait",
      "a:open",
    ]);
  });

  it("tells the person once when the server stays silent, and keeps waiting", () => {
    const silent = { ...saved, silent: true };

    expect(stepsThrough([on(saved), on(silent), WAITED_OUT, on(silent)])).toEqual([
      "a:wait",
      "a:wait",
      "a:tell",
      "a:wait",
    ]);
    expect(stepsThrough([on({ ...silent, hasDownloads: true }), WAITED_OUT])).toEqual([
      "a:wait",
      "a:tell",
    ]);
  });

  it("opens when the server signs the session out after the person was told", () => {
    const silent = { ...saved, silent: true };

    expect(stepsThrough([on(saved), WAITED_OUT, on(silent), on(signedOut)])).toEqual([
      "a:wait",
      "a:tell",
      "a:wait",
      "a:open",
    ]);
  });

  it("asks the signed-in person when the server answers after they were told", () => {
    expect(stepsThrough([on(saved), WAITED_OUT, on(signedIn)])).toEqual([
      "a:wait",
      "a:tell",
      "a:signedIn",
    ]);
  });

  it("signs out for a link the signed-in person agreed to, then opens it", () => {
    expect(stepsThrough([on(signedIn), AGREED, on(signedIn), on(signedOut)])).toEqual([
      "a:signedIn",
      "a:signingOut",
      "a:signingOut",
      "a:open",
    ]);
  });

  it("asks again about a link that replaces one the person agreed to", () => {
    expect(stepsThrough([on(signedIn), AGREED, opened("b")])).toEqual([
      "a:signedIn",
      "a:signingOut",
      "b:signedIn",
    ]);
  });

  it("lets a second link replace the waiting one, with a wait of its own", () => {
    expect(stepsThrough([on(saved), WAITED_OUT, opened("b"), WAITED_OUT, on(signedOut)])).toEqual([
      "a:wait",
      "a:tell",
      "b:wait",
      "b:tell",
      "b:open",
    ]);
  });

  it("decides the same way with no saved answer", () => {
    expect(stepsThrough([on(unheard), on(signedIn)])).toEqual(["a:wait", "a:signedIn"]);
    expect(stepsThrough([on(unheard), on(signedOut)])).toEqual(["a:wait", "a:open"]);
    expect(stepsThrough([on(unheard), WAITED_OUT])).toEqual(["a:wait", "a:tell"]);
  });

  it("drops a link a server without an owner has nothing to open for", () => {
    expect(stepsThrough([on({ ...signedOut, hasOwner: false })])).toEqual(["a:drop"]);
  });
});

const answered = (offer: InviteOffer, isSaved?: true): QueryState<InviteOffer> =>
  isSaved === undefined
    ? { status: "success", data: offer }
    : { status: "success", data: offer, saved: isSaved };

const lookupRefused = (error: Extract<QueryState<InviteOffer>, { status: "error" }>["error"]) =>
  ({ status: "error", error, retry: () => undefined }) satisfies QueryState<InviteOffer>;

const SIGN_IN_ALICE: InviteOffer = {
  kind: "signIn",
  username: "Alice",
  invitedBy: "aiko",
  expiresAt: 900_000,
};

const JOIN: InviteOffer = { kind: "join", role: "member", invitedBy: "aiko", expiresAt: 900_000 };

describe("signedInChoice", () => {
  it("offers to switch to the person a sign-in invite names", () => {
    expect(signedInChoice("aiko", answered(SIGN_IN_ALICE))).toEqual({
      kind: "switch",
      to: "Alice",
    });
  });

  it("offers to switch to someone new for a join invite", () => {
    expect(signedInChoice("aiko", answered(JOIN))).toEqual({ kind: "switch", to: null });
  });

  it("says the person is already signed in, whatever the username's case", () => {
    expect(signedInChoice("alice", answered(SIGN_IN_ALICE))).toEqual({ kind: "same" });
  });

  it("waits for the server's answer rather than a saved one", () => {
    expect(signedInChoice("aiko", { status: "loading" })).toEqual({ kind: "wait" });
    expect(signedInChoice("aiko", answered(SIGN_IN_ALICE, true))).toEqual({ kind: "wait" });
  });

  it("tells an invite that ran out or was used from a code that never was one", () => {
    expect(signedInChoice("aiko", lookupRefused(new Expired({ message: "gone" })))).toEqual({
      kind: "ended",
      expired: true,
    });
    expect(signedInChoice("aiko", lookupRefused(new NotFound({ message: "none" })))).toEqual({
      kind: "ended",
      expired: false,
    });
    expect(signedInChoice("aiko", lookupRefused(new InvalidArgs({ message: "bad" })))).toEqual({
      kind: "ended",
      expired: false,
    });
  });

  it("passes on any other failure", () => {
    const cause = new TransportError({
      operation: "core.accounts.invites.lookup",
      message: "offline",
      cause: null,
    });

    expect(signedInChoice("aiko", lookupRefused(cause))).toEqual({ kind: "failed", cause });
  });
});
