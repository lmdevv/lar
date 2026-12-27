import { describe, expect, it } from "vitest";

import { alphaOf, clearOf } from "./color";

describe("alphaOf", () => {
  it("keeps the color and sets the alpha channel", () => {
    expect(alphaOf("#ffffff", 0.5)).toBe("#ffffff80");
    expect(alphaOf("#000000", 0.3)).toBe("#0000004d");
    expect(alphaOf("#000", 1)).toBe("#000000ff");
    expect(alphaOf("#1F1F1FEB", 0.14)).toBe("#1F1F1F24");
  });

  it("clamps alpha to [0, 1] and fades non-hex strings to clear", () => {
    expect(alphaOf("#ffffff", -1)).toBe("#ffffff00");
    expect(alphaOf("#ffffff", 2)).toBe("#ffffffff");
    expect(alphaOf("rgb(0, 0, 0)", 0.5)).toBe("transparent");
  });
});

describe("clearOf", () => {
  it("keeps the color and drops the alpha", () => {
    expect(clearOf("#ffffff")).toBe("#ffffff00");
    expect(clearOf("#1F1F1FEB")).toBe("#1F1F1F00");
    expect(clearOf("#000")).toBe("#00000000");
  });

  it("fades anything else to clear", () => {
    expect(clearOf("transparent")).toBe("transparent");
    expect(clearOf("rgb(0, 0, 0)")).toBe("transparent");
  });
});
