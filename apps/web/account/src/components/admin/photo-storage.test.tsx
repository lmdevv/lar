import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { PhotoLimitView, limitDraft, limitTyped } from "./photo-storage";
import type { PhotoLimitViewProps } from "./photo-storage";
import { disabledButton, noop, textOf } from "./testing";

const props: PhotoLimitViewProps = {
  room: { usedBytes: 12_300_000_000, limitBytes: 50_000_000_000 },
  draft: "50",
  busy: false,
  onChange: noop,
  onLimit: noop,
};

const canSave = (draft: string, room = props.room): boolean =>
  !disabledButton(<PhotoLimitView {...props} room={room} draft={draft} />, "Save photo limit");

describe("what is typed as a limit", () => {
  it("is GB, with a comma or a dot, and nothing is no limit", () => {
    expect(["", " ", "50", "2.5", "0,25", "0", " 7 "].map(limitTyped)).toEqual([
      null,
      null,
      50_000_000_000,
      2_500_000_000,
      250_000_000,
      0,
      7_000_000_000,
    ]);
  });

  it("is refused where it is no number, or could be read as two", () => {
    expect(["-1", "50 GB", "1,000", "1.000", "1e3", ".", "9".repeat(20)].map(limitTyped)).toEqual(
      Array.from({ length: 7 }, () => undefined),
    );
  });

  it("starts as what is saved, to the byte", () => {
    expect([null, 0, 2_500_000_000, 1_234, 50_000_000_000].map(limitDraft)).toEqual([
      "",
      "0",
      "2.5",
      "0.000001234",
      "50",
    ]);
  });
});

describe("PhotoLimitView", () => {
  it("shows what is taken, of a limit where there is one", () => {
    expect(textOf(<PhotoLimitView {...props} />)).toContain("12.3 GB of 50 GB used");
    expect(textOf(<PhotoLimitView {...props} />)).toContain("Save photo limit No limit");

    const free = (
      <PhotoLimitView {...props} room={{ usedBytes: 12_300_000_000, limitBytes: null }} draft="" />
    );

    expect(textOf(free)).toContain("12.3 GB used Limit");
    expect(textOf(free)).not.toContain("No limit");
    expect(renderToStaticMarkup(free)).toContain('placeholder="No limit"');
  });

  it("saves only a change that is a limit", () => {
    expect(disabledButton(<PhotoLimitView {...props} />, "Save photo limit")).toBe(true);
    expect(disabledButton(<PhotoLimitView {...props} draft="60" />, "Save photo limit")).toBe(
      false,
    );
    expect(disabledButton(<PhotoLimitView {...props} draft="" />, "Save photo limit")).toBe(false);
    expect(disabledButton(<PhotoLimitView {...props} draft="60" busy />, "Save photo limit")).toBe(
      true,
    );

    const wrong = <PhotoLimitView {...props} draft="1,000" />;

    expect(disabledButton(wrong, "Save photo limit")).toBe(true);
    expect(textOf(wrong)).toContain("A number of GB, such as 50 or 2.5");
  });

  it("has nothing to save in another spelling of the limit that is set", () => {
    const set = { usedBytes: 0, limitBytes: 1_500_000_000 };

    expect(["50.0", "50,00", " 50 ", "050"].map((draft) => canSave(draft))).toEqual(
      Array.from({ length: 4 }, () => false),
    );
    expect(canSave("1,5", set)).toBe(false);
    expect(canSave("1,51", set)).toBe(true);
    expect(canSave(" ", { usedBytes: 0, limitBytes: null })).toBe(false);
  });

  it("finds no fault in a saved limit that is no round number of GB", () => {
    const odd = { usedBytes: 0, limitBytes: 1_234 };

    expect(textOf(<PhotoLimitView {...props} room={odd} draft={limitDraft(1_234)} />)).toContain(
      "0 B of 1 KB",
    );
    expect(
      textOf(<PhotoLimitView {...props} room={odd} draft={limitDraft(1_234)} />),
    ).not.toContain("A number of GB");
  });
});
