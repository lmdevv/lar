import { describe, expect, it } from "vitest";

import { createArmedMenus } from "./armed-menus";
import { settleEntries } from "./row-actions";
import type { MenuEntry } from "./row-actions";

/** An enabled action entry named `key`. */
const entry = (key: string, title = key): MenuEntry => ({
  kind: "action",
  key,
  title,
  subtitle: null,
  icon: "link",
  disabled: false,
  destructive: false,
  run: () => undefined,
});

const menus = () => createArmedMenus<string, ReadonlyArray<MenuEntry>>(settleEntries);

/** What a row's menu shows: each entry's key, with `(off)` after a disabled one. */
const shown = (entries: ReadonlyArray<MenuEntry> | null): ReadonlyArray<string> | null =>
  entries === null
    ? null
    : entries.map((each) =>
        each.kind === "action" && each.disabled ? `${each.key} (off)` : each.key,
      );

/** The current arming, which a test hands back as the source would. */
const armingOf = (store: ReturnType<typeof menus>) => {
  const arming = store.arming();

  if (arming === null) throw new Error("No row is armed");

  return arming;
};

describe("createArmedMenus", () => {
  it("keeps one row's menu live: arming another row takes the first one's entries away", () => {
    const store = menus();

    store.arm("row-a", "album A");
    store.publish(armingOf(store), [entry("next")]);
    expect(shown(store.entriesOf("row-a"))).toEqual(["next"]);

    store.arm("row-b", "album B");
    expect(store.entriesOf("row-a")).toBeNull();
    expect(store.entriesOf("row-b")).toBeNull();
    expect(store.arming()).toMatchObject({ row: "row-b", target: "album B" });
  });

  it("drops entries built for an earlier press, the same row's included", () => {
    const store = menus();

    store.arm("row-a", "album A");
    const first = armingOf(store);

    store.arm("row-b", "album B");
    store.publish(first, [entry("next")]);
    expect(store.entriesOf("row-a")).toBeNull();
    expect(store.entriesOf("row-b")).toBeNull();

    store.arm("row-a", "album A");
    const again = armingOf(store);

    store.publish(first, [entry("stale")]);
    expect(store.entriesOf("row-a")).toBeNull();
    store.publish(again, [entry("next")]);
    expect(shown(store.entriesOf("row-a"))).toEqual(["next"]);
  });

  it("keeps a row's entries through its next press, until that press's build answers", () => {
    const store = menus();

    store.arm("row-a", "album A");
    store.publish(armingOf(store), [entry("next")]);
    store.arm("row-a", "album A");

    expect(shown(store.entriesOf("row-a"))).toEqual(["next"]);
  });

  it("fixes a menu's items at its first build: later builds change items only in place", () => {
    const store = menus();

    store.arm("row-a", "playlist A");
    const arming = armingOf(store);

    store.publish(arming, [entry("download"), entry("edit"), entry("delete")]);
    // The playlist's answer adds the queue actions at the top: they wait for the next press.
    store.publish(arming, [
      entry("next"),
      entry("download"),
      entry("edit", "Edit songs"),
      entry("delete"),
    ]);
    expect(shown(store.entriesOf("row-a"))).toEqual(["download", "edit", "delete"]);
    expect(store.entriesOf("row-a")?.[1]?.title).toBe("Edit songs");

    // An item a later build no longer has stays in its place, disabled.
    store.publish(arming, [entry("download"), entry("delete")]);
    expect(shown(store.entriesOf("row-a"))).toEqual(["download", "edit (off)", "delete"]);

    // The next press builds the set anew.
    store.arm("row-a", "playlist A");
    store.publish(armingOf(store), [entry("next"), entry("download")]);
    expect(shown(store.entriesOf("row-a"))).toEqual(["next", "download"]);
  });

  it("forgets a row that leaves the screen, but not the armed one when another leaves", () => {
    const store = menus();

    store.arm("row-a", "album A");
    store.publish(armingOf(store), [entry("next")]);
    store.disarm("row-b");
    expect(shown(store.entriesOf("row-a"))).toEqual(["next"]);

    store.disarm("row-a");
    expect(store.arming()).toBeNull();
  });

  it("keeps the arming the same object while entries change, and tells listeners", () => {
    const store = menus();
    let heard = 0;

    store.subscribe(() => {
      heard += 1;
    });
    store.arm("row-a", "album A");
    const arming = store.arming();

    store.publish(armingOf(store), [entry("next")]);
    expect(store.arming()).toBe(arming);
    expect(heard).toBe(2);
  });
});
