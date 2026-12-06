import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type { ApprovalPhase } from "./people/approval";
import { button, sharedPicker, tile } from "./people/fixtures";
import { SharedPickerView, kidHolder } from "./shared-picker";

const noop = (): void => undefined;

const LOCKED = { state: "locked", because: ["kid-listed"], opensWith: "self" } as const;

const dad = tile("dad", { lock: LOCKED });

const mia = tile("mia", { kid: true });

const picker = sharedPicker([dad, mia]);

const leaving = (phase: ApprovalPhase): string =>
  renderToStaticMarkup(
    <SharedPickerView
      picker={picker}
      opening={{ kind: "idle" }}
      leave={{ kid: mia, phase }}
      onPick={noop}
      onAskLeave={noop}
    />,
  );

describe("SharedPickerView", () => {
  it("offers a kid who holds the device an adult's leave", () => {
    const html = leaving({ kind: "idle" });

    expect(html).toContain("mia is using this device. An adult can let them leave.");
    expect(button(html, "Ask an adult").disabled).toBe(false);
    expect(button(leaving({ kind: "asking" }), "Ask an adult").disabled).toBe(true);
  });
});

describe("kidHolder", () => {
  it("is the kid whose tile holds the device, and no one for an adult holder", () => {
    expect(kidHolder(sharedPicker([dad, mia], { holder: mia.userId }))).toBe(mia);
    expect(kidHolder(sharedPicker([dad, mia], { holder: dad.userId }))).toBeNull();
    expect(kidHolder(sharedPicker([dad, mia]))).toBeNull();
  });
});
