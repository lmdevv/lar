import { TypeIcon } from "lucide-react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { SubtitleAppearancePanel, SubtitleUtilityButton } from "./subtitle-appearance";

describe("subtitle appearance", () => {
  it("renders Size, Color, and Backdrop controls without a sample subtitle preview", () => {
    const html = renderToStaticMarkup(
      <SubtitleAppearancePanel
        style={{ size: "medium", color: "yellow", backdrop: "shadow" }}
        onBack={() => undefined}
        onChange={() => undefined}
      />,
    );

    expect(html).toContain('aria-label="Back to tracks"');
    expect(html).toContain('aria-label="Size"');
    expect(html).toContain('aria-label="Color"');
    expect(html).toContain('aria-label="Backdrop"');
    expect(html).toContain("bg-subtitle-yellow");
    expect(html).toContain("bg-dark-text");
    expect(html).toContain("bg-transparent");
    expect(html).toContain("hover:bg-text/5");
    expect(html).toContain("data-checked:bg-text/10");
    expect(html).toContain("data-checked:border-text/15");
    expect(html).not.toContain("bg-text/6");
    expect(html).not.toContain("Sample subtitle");
  });

  it("renders the icon-only utility trigger with its accessible label", () => {
    const html = renderToStaticMarkup(
      <SubtitleUtilityButton label="Appearance" tooltip="Subtitle style" onClick={() => undefined}>
        <TypeIcon aria-hidden />
      </SubtitleUtilityButton>,
    );

    expect(html).toContain('aria-label="Appearance"');
    expect(html).not.toContain(">Appearance<");
  });
});
