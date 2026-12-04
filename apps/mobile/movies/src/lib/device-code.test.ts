import { describe, expect, it } from "vitest";

import * as fc from "fast-check";

import { USER_CODE_LENGTH } from "@lar-media/mobile-core/scanned-code";

import { approvalAddress, codeGroups, codeLetters, expiresInLine, spokenCode } from "./device-code";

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

  it("shows the approval page without scheme or code", () => {
    expect(approvalAddress("https://cinema.home/device?code=BCDF-GHJK")).toBe("cinema.home/device");
  });

  it("keeps up to eight code characters as typed", () => {
    expect(codeLetters(" hd5r-5gtl ")).toBe("HD5R5GTL");
    expect(codeLetters("hd5r 5gtl xyz")).toBe("HD5R5GTL");
    fc.assert(
      fc.property(fc.string(), (typed) => {
        const letters = codeLetters(typed);

        expect(letters.length).toBeLessThanOrEqual(USER_CODE_LENGTH);
        expect(letters).toMatch(/^[A-Z0-9]*$/u);
        expect(codeLetters(letters)).toBe(letters);
      }),
    );
  });
});
