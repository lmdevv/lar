import { holdGuestSignIn } from "@lar-media/sdk/promise";
import { jwtExpiringAt } from "@lar-media/sdk/testing/fake-convex";
import { describe, expect, it } from "vitest";

import { makeBrowserTabs } from "./testing/browser-tabs";

const tokens = (id: string): string =>
  JSON.stringify({
    token: jwtExpiringAt(Date.now() + 3_600_000, id),
    refreshToken: `refresh-${id}`,
  });

describe("guest browser handoff", () => {
  it("refuses a different session of the same person before redeeming", async () => {
    const tabs = await makeBrowserTabs({ count: 1, delivery: "at once" });
    const other = tokens("member|new-session");
    await tabs.tab(0).write((tx) => tx.set("lar.session", other));
    expect(await holdGuestSignIn(tabs.tab(0), "member|confirmed-session")).toBeNull();
    expect((await tabs.items()).get("lar.session")).toBe(other);
  });
  it("keeps only tokens and preserves the browser's device", async () => {
    const tabs = await makeBrowserTabs({ count: 1, delivery: "at once" });
    const store = tabs.tab(0);
    await store.write(async (tx) => {
      await tx.set("lar.device", "device-record");
    });
    const held = await holdGuestSignIn(store, null);

    if (held === null) throw new Error("Expected held sign-in");
    const guest = tokens("guest|session");
    await held.storage.setItem("lar.session", guest);
    expect(await held.keep()).toBe(true);
    const items = await tabs.items();
    expect(items.get("lar.device")).toBe("device-record");
    expect(items.get("lar.session")).toBe(guest);
    expect([...items.keys()]).toEqual(["lar.device", "lar.session"]);
  });
  it("keeps a guest signed in with a custom token storage key", async () => {
    const tabs = await makeBrowserTabs({ count: 1, delivery: "at once" });
    const held = await holdGuestSignIn(tabs.tab(0), null);

    if (held === null) throw new Error("Expected held sign-in");
    const guest = tokens("guest|custom-session");
    await held.storage.setItem("custom-key", guest);
    expect(await held.keep()).toBe(true);
    expect((await tabs.items()).get("lar.session")).toBe(guest);
  });
  it("does not change the member's session while a redemption is held or cancelled", async () => {
    const tabs = await makeBrowserTabs({ count: 1, delivery: "at once" });
    const store = tabs.tab(0);
    const member = tokens("member|session");
    await store.write((tx) => tx.set("lar.session", member));
    const held = await holdGuestSignIn(store, "member|session");

    if (held === null) throw new Error("Expected held sign-in");
    await held.storage.setItem("lar.session", tokens("guest|session"));
    expect((await tabs.items()).get("lar.session")).toBe(member);
    expect(await held.keep()).toBe(true);
    expect((await tabs.items()).get("lar.revoked:member|session")).toBe("revoked");
  });
  it("accepts a renewal of the same session and revokes its current tokens", async () => {
    const tabs = await makeBrowserTabs({ count: 1, delivery: "at once" });
    const store = tabs.tab(0);
    await store.write((tx) => tx.set("lar.session", tokens("member|session")));
    const held = await holdGuestSignIn(store, "member|session");

    const renewed = JSON.stringify({
      token: jwtExpiringAt(Date.now() + 7_200_000, "member|session"),
      refreshToken: "renewed",
    });

    await store.write((tx) => tx.set("lar.session", renewed));

    if (held === null) throw new Error("Expected held sign-in");
    await held.storage.setItem("lar.session", tokens("guest|session"));
    expect(await held.keep()).toBe(true);
    expect(await held.keep()).toBe(true);
    expect((await tabs.items()).get("lar.signOut:member|session")).toBe(renewed);
  });

  it("never overwrites a sign-in another tab changed during redemption", async () => {
    const tabs = await makeBrowserTabs({ count: 2, delivery: "at once" });
    const held = await holdGuestSignIn(tabs.tab(0), null);

    if (held === null) throw new Error("Expected held sign-in");
    await held.storage.setItem("lar.session", tokens("guest|session"));
    const other = tokens("member|other");
    await tabs.tab(1).write((tx) => tx.set("lar.session", other));
    expect(await held.keep()).toBe(false);
    expect((await tabs.items()).get("lar.session")).toBe(other);
    expect((await tabs.items()).get("lar.revoked:guest|session")).toBe("revoked");
  });
});
