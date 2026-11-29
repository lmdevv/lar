import { describe, expect, it } from "vitest";

import { createArmedMenus } from "./armed-menus";

describe("createArmedMenus", () => {
  it("keeps one row's menu live: arming another row takes the first one's entries away", () => {
    const menus = createArmedMenus<string, ReadonlyArray<string>>();

    menus.arm("row-a", "album A");
    menus.publish("row-a", ["Play next"]);
    expect(menus.entriesOf("row-a")).toEqual(["Play next"]);

    menus.arm("row-b", "album B");
    expect(menus.entriesOf("row-a")).toBeNull();
    expect(menus.entriesOf("row-b")).toBeNull();
    expect(menus.arming()).toEqual({ row: "row-b", target: "album B" });
  });

  it("drops entries a source built for a row armed before the current one", () => {
    const menus = createArmedMenus<string, ReadonlyArray<string>>();

    menus.arm("row-a", "album A");
    menus.arm("row-b", "album B");
    menus.publish("row-a", ["Play next"]);

    expect(menus.entriesOf("row-a")).toBeNull();
    expect(menus.entriesOf("row-b")).toBeNull();
  });

  it("keeps a row's entries when it is armed again, until its source answers", () => {
    const menus = createArmedMenus<string, ReadonlyArray<string>>();

    menus.arm("row-a", "album A");
    menus.publish("row-a", ["Play next"]);
    menus.arm("row-a", "album A, drawn again");

    expect(menus.entriesOf("row-a")).toEqual(["Play next"]);
  });

  it("forgets a row that leaves the screen, but not the armed one when another leaves", () => {
    const menus = createArmedMenus<string, ReadonlyArray<string>>();

    menus.arm("row-a", "album A");
    menus.publish("row-a", ["Play next"]);
    menus.disarm("row-b");
    expect(menus.entriesOf("row-a")).toEqual(["Play next"]);

    menus.disarm("row-a");
    expect(menus.arming()).toBeNull();
  });

  it("keeps the arming the same object while entries change, and tells listeners", () => {
    const menus = createArmedMenus<string, ReadonlyArray<string>>();
    let heard = 0;

    menus.subscribe(() => {
      heard += 1;
    });
    menus.arm("row-a", "album A");
    const arming = menus.arming();
    menus.publish("row-a", ["Play next"]);

    expect(menus.arming()).toBe(arming);
    expect(heard).toBe(2);
  });
});
