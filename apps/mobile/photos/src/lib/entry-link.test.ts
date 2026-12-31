import { Unauthenticated } from "@lar-media/contracts/errors";
import { waitFor } from "@lar-media/mobile-core/link-wait";
import type { LinkWait } from "@lar-media/mobile-core/link-wait";
import { describe, expect, it } from "vitest";

import { entryLinkStep, entryPath, parseEntryLink } from "./entry-link";
import type { EntryLink, EntryLinkStep } from "./entry-link";
import { sessionPhase, settle } from "./session-phase";
import type { PhaseInputs, SettledPhase } from "./session-phase";
import { aiko, signedIn } from "./test-phase";

describe("parseEntryLink", () => {
  it("reads the app's own links, which name no server unless asked", () => {
    expect(parseEntryLink("larphotos://invite/mi_abc.23xyz9k")).toEqual({
      kind: "invite",
      secret: "mi_abc.23xyz9k",
      server: null,
    });
    expect(parseEntryLink("larphotos:///reset/mr_tok.en-1/")).toEqual({
      kind: "reset",
      secret: "mr_tok.en-1",
      server: null,
    });
    expect(
      parseEntryLink("larphotos://invite/abc?server=http%3A%2F%2F100.94.55.81%3A8091"),
    ).toEqual({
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
    expect(parseEntryLink("photos.example/reset#mr_tok.x")).toEqual({
      kind: "reset",
      secret: "mr_tok.x",
      server: "photos.example",
    });
    expect(parseEntryLink("https://home.example/media/invite/#abc")).toMatchObject({
      server: "https://home.example/media",
    });
  });

  it("refuses old path links, as the account client does", () => {
    expect(parseEntryLink("http://100.94.55.81:8091/invite/abc23xyz9k")).toBeNull();
  });

  it("is not fooled by other links or bad codes", () => {
    expect(parseEntryLink("https://photos.example")).toBeNull();
    expect(parseEntryLink("https://photos.example/albums/abc")).toBeNull();
    expect(parseEntryLink("larphotos://album/abc")).toBeNull();
    expect(parseEntryLink("larphotos://invite/a%2Fb")).toBeNull();
    expect(parseEntryLink("larphotos://invite/%E0%A4%A")).toBeNull();
    expect(parseEntryLink("ftp://photos.example/invite#abc")).toBeNull();
  });
});

describe("entryPath", () => {
  it("opens the link's screen", () => {
    expect(entryPath({ kind: "reset", secret: "tok", server: null })).toBe("/reset/tok");
    expect(entryPath({ kind: "invite", secret: "mi_a.b", server: null })).toBe("/invite/mi_a.b");
  });
});

const saved: PhaseInputs = { ...signedIn, saved: true };

const unheard: PhaseInputs = { ...signedIn, hasOwner: undefined, me: undefined };

const refused: PhaseInputs = {
  ...signedIn,
  me: new Unauthenticated({ message: "Session ended" }),
  refused: true,
};

const signedOut: PhaseInputs = { ...signedIn, auth: "signedOut", me: undefined };

const signedOutPhase = settle(sessionPhase(signedOut), null);

const HOME = "http://100.94.55.81:8091";

/** A waiting invite for `server`, or for the connected one when it is null. */
const invite = (secret: string, server: string | null = null) => ({
  link: { kind: "invite", secret, server } satisfies EntryLink,
});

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
  let link = invite("a");
  let shown: SettledPhase | null = null;
  let kept: LinkWait<typeof link> | null = null;
  let agreed: typeof link | null = null;

  for (const moment of moments) {
    if ("inputs" in moment) shown = settle(sessionPhase(moment.inputs), shown);

    if ("opened" in moment) link = invite(moment.opened);

    if ("waitedOut" in moment) kept = { ...waitFor(kept, link), waitedOut: true };

    if ("agreed" in moment) agreed = link;

    const wait: LinkWait<typeof link> = waitFor(kept, link);
    const step: EntryLinkStep = entryLinkStep(shown, wait, HOME, agreed === link);

    if (step === "tell") kept = { ...wait, told: true };

    steps.push(`${link.link.secret}:${step}`);
  }

  return steps;
};

describe("entryLinkStep", () => {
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

  it("asks a person whose session may see no photos about a link too", () => {
    const tile = { ...signedIn, me: { ...aiko, scopes: ["music:play"] as const } };

    expect(stepsThrough([on(tile), AGREED, on(signedOut)])).toEqual([
      "a:signedIn",
      "a:signingOut",
      "a:open",
    ]);
  });

  it("decides the same way with no saved answer", () => {
    expect(stepsThrough([on(unheard), WAITED_OUT])).toEqual(["a:wait", "a:tell"]);
  });

  it("drops a link a server without an owner has nothing to open for", () => {
    expect(stepsThrough([on({ ...signedOut, hasOwner: false })])).toEqual(["a:drop"]);
  });

  it("opens a link for the connected server, named with or without its scheme, or not named", () => {
    const steps = [HOME, "100.94.55.81:8091", null].map((server) =>
      entryLinkStep(signedOutPhase, waitFor(null, invite("a", server)), HOME, false),
    );

    expect(steps).toEqual(["open", "open", "open"]);
  });

  it("drops a link for another server, whoever is signed in and before the server answers", () => {
    const steps = [signedOutPhase, settle(sessionPhase(signedIn), null), null].map((phase) =>
      entryLinkStep(phase, waitFor(null, invite("a", "photos.example")), HOME, false),
    );

    expect(steps).toEqual(["drop", "drop", "drop"]);
  });
});
