import { describe, expect, it } from "vitest";

import { parseRadioView } from "./view-preference";

describe("radio view preference", () => {
  it("defaults to covers when unset or unrecognized", () => {
    expect(parseRadioView(null)).toBe("covers");
    expect(parseRadioView("")).toBe("covers");
    expect(parseRadioView("grid")).toBe("covers");
    expect(parseRadioView("list")).toBe("list");
    expect(parseRadioView("covers")).toBe("covers");
  });
});
