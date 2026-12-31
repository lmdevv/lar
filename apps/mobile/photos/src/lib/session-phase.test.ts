import { Unauthenticated } from "@lar-media/contracts/errors";
import { TransportError } from "@lar-media/sdk/effect";
import { afterEach, describe, expect, it } from "vitest";

import { sameScreens, sessionPhase, settle } from "./session-phase";
import type { SettledPhase } from "./session-phase";
import { aiko, asUserId, signedIn } from "./test-phase";
import {
  followRelease,
  GENERIC_LINE,
  stopFollowing,
  unreadableAnswer,
  UPDATE_LINE,
} from "./test-release";

describe("sessionPhase", () => {
  it("waits for the server, then calls a silent one unreachable", () => {
    expect(sessionPhase({ ...signedIn, hasOwner: undefined }).kind).toBe("connecting");
    expect(sessionPhase({ ...signedIn, auth: "loading", silent: true }).kind).toBe("unreachable");
  });

  it("asks for the owner on a server without one, even with an old session", () => {
    expect(sessionPhase({ ...signedIn, hasOwner: false }).kind).toBe("needsOwner");
  });

  it("waits for the launch's silent sign-in before it shows Sign in (D48)", () => {
    const signedOut = { ...signedIn, auth: "signedOut" as const, me: undefined };

    expect(sessionPhase({ ...signedOut, launch: "pending" }).kind).toBe("connecting");
    expect(sessionPhase({ ...signedOut, launch: "failed" }).kind).toBe("unreachable");
  });

  it("names the person this app last signed in as on Sign in (D59)", () => {
    expect(sessionPhase({ ...signedIn, auth: "signedOut", me: undefined })).toEqual({
      kind: "signedOut",
      person: { userId: aiko.userId, username: "aiko" },
    });
  });

  it("waits while a sign-in issues the grant and enrolls", () => {
    expect(sessionPhase({ ...signedIn, signingIn: true }).kind).toBe("connecting");
  });

  it("waits while the SDK settles a refused session", () => {
    const refused = new Unauthenticated({ message: "Session ended" });

    expect(sessionPhase({ ...signedIn, me: refused, refused: true }).kind).toBe("connecting");
  });

  it("opens on saved answers until the server's silence runs out", () => {
    const saved = { ...signedIn, saved: true };

    expect(sessionPhase(saved)).toEqual({ kind: "ready", me: aiko, saved: true });
    expect(sessionPhase({ ...saved, silent: true }).kind).toBe("unreachable");
  });

  it("lets a sign-out win over saved answers", () => {
    expect(sessionPhase({ ...signedIn, saved: true, auth: "signedOut", me: undefined }).kind).toBe(
      "signedOut",
    );
  });

  it("says so when the session may see no photos (ADR 0032)", () => {
    const tile = { ...aiko, scopes: ["movies:play", "music:play"] as const };

    expect(sessionPhase({ ...signedIn, me: tile })).toEqual({
      kind: "withoutPhotos",
      me: tile,
      saved: false,
    });
  });
});

const ready: SettledPhase = { kind: "ready", me: aiko, saved: false };

const savedReady: SettledPhase = { kind: "ready", me: aiko, saved: true };

describe("settle", () => {
  it("keeps the screens on show while the server is heard from again", () => {
    expect(settle({ kind: "connecting" }, ready)).toBe(ready);
    expect(settle({ kind: "unreachable" }, ready)).toBe(ready);
  });

  it("shows a server that never answered as unreachable, over saved screens too", () => {
    expect(settle({ kind: "unreachable" }, null)).toEqual({ kind: "unreachable" });
    expect(settle({ kind: "unreachable" }, savedReady)).toEqual({ kind: "unreachable" });
    expect(settle({ kind: "connecting" }, savedReady)).toBe(savedReady);
  });
});

describe("sameScreens", () => {
  it("is the same kind for the same person", () => {
    const renamed: SettledPhase = { ...ready, me: { ...aiko, displayName: "Aiko" } };
    const other: SettledPhase = { ...ready, me: { ...aiko, userId: asUserId("mateo") } };

    expect(sameScreens(renamed, ready)).toBe(true);
    expect(sameScreens(other, ready)).toBe(false);
    expect(sameScreens({ kind: "unreachable" }, ready)).toBe(false);
  });

  it("takes the server's answer in place of a saved one, so its silence later keeps the screens", () => {
    expect(sameScreens(ready, savedReady)).toBe(false);
  });
});

const unreadableMe = () => unreadableAnswer("core.auth.sessions.current");

describe("a signed-in person this app can't read", () => {
  afterEach(stopFollowing);

  it("asks to update the app on the out-of-reach screen when the server is newer", async () => {
    await followRelease("0.10.0");

    expect(sessionPhase({ ...signedIn, me: unreadableMe() })).toEqual({
      kind: "unreachable",
      unreadable: { line: UPDATE_LINE, retry: signedIn.retryMe },
    });
  });

  it("keeps the generic line when the releases match", async () => {
    await followRelease("0.9.0");

    expect(sessionPhase({ ...signedIn, me: unreadableMe() })).toEqual({
      kind: "unreachable",
      unreadable: { line: GENERIC_LINE, retry: signedIn.retryMe },
    });
  });

  it("leaves any other failure out of reach, with no line", () => {
    const dropped = new TransportError({
      operation: "core.auth.sessions.current",
      message: "socket closed",
      cause: null,
    });

    expect(sessionPhase({ ...signedIn, me: dropped })).toEqual({ kind: "unreachable" });
  });
});
