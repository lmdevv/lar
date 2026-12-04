import { USER_CODE_LENGTH, readScannedCode } from "@lar-media/mobile-core/scanned-code";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  approvalAddress,
  approvalLink,
  codeGroups,
  codeLetters,
  expiresInLine,
  shownCode,
  spokenCode,
} from "./device-code";

describe("device code", () => {
  it("splits the code into its groups of boxes", () => {
    expect(codeGroups("bcdf-ghjk")).toEqual([
      ["B", "C", "D", "F"],
      ["G", "H", "J", "K"],
    ]);
    expect(codeGroups("J7K4P2")).toEqual([["J", "7", "K", "4", "P", "2"]]);
    expect(spokenCode("BCDF-GHJK")).toBe("B C D F, G H J K");
  });

  it("counts down to expiry", () => {
    expect(expiresInLine(292_000, 0)).toBe("Expires in 4:52");
    expect(expiresInLine(500, 0)).toBe("Expires in 0:01");
    expect(expiresInLine(0, 10_000)).toBe("Expires in 0:00");
  });

  it("links to the approval page, which a scanner reads back as the code on its server", () => {
    const link = approvalLink("https://music.home", "BCDF-GHJK");

    expect(link).toBe("https://music.home/device?code=BCDF-GHJK");
    expect(approvalAddress(link)).toBe("music.home/device");
    expect(readScannedCode(link, () => null)).toEqual({
      kind: "device",
      userCode: "BCDF-GHJK",
      server: "https://music.home",
    });
  });

  it("keeps up to eight code characters as typed, shown with the dash", () => {
    expect(codeLetters(" hd5r-5gtl ")).toBe("HD5R5GTL");
    expect(codeLetters("hd5r 5gtl xyz")).toBe("HD5R5GTL");
    expect(shownCode("HD5")).toBe("HD5");
    expect(shownCode("HD5R5G")).toBe("HD5R-5G");
    fc.assert(
      fc.property(fc.string(), (typed) => {
        const letters = codeLetters(typed);

        expect(letters.length).toBeLessThanOrEqual(USER_CODE_LENGTH);
        expect(letters).toMatch(/^[A-Z0-9]*$/u);
        expect(codeLetters(letters)).toBe(letters);
        expect(codeLetters(shownCode(letters))).toBe(letters);
      }),
    );
  });
});
