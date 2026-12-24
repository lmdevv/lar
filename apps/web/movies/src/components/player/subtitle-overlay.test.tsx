import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { SubtitleCueGroup } from "./subtitle-overlay";

describe("SubtitleCueGroup", () => {
  it("renders nothing when no cues are active", () => {
    expect(
      renderToStaticMarkup(
        <SubtitleCueGroup
          cues={[]}
          style={{ size: "medium", color: "white", backdrop: "shadow" }}
        />,
      ),
    ).toBe("");
  });

  it("renders bottom and top regions with appearance data attributes and inline formatting", () => {
    const html = renderToStaticMarkup(
      <SubtitleCueGroup
        cues={[
          {
            key: "top:0:2:0",
            region: "top",
            nodes: [{ kind: "italic", children: [{ kind: "text", text: "Chapter One" }] }],
          },
          {
            key: "bottom:0:2:1",
            region: "bottom",
            nodes: [
              { kind: "text", text: "Hello " },
              { kind: "bold", children: [{ kind: "text", text: "world" }] },
              { kind: "br" },
              { kind: "underline", children: [{ kind: "text", text: "again" }] },
            ],
          },
        ]}
        style={{ size: "large", color: "yellow", backdrop: "box" }}
        insets={{ top: 10, right: 40, bottom: 10, left: 40 }}
        liftPx={120}
      />,
    );

    expect(html).toContain('data-slot="subtitle-overlay"');
    expect(html).toContain('data-subtitle-size="large"');
    expect(html).toContain('data-subtitle-color="yellow"');
    expect(html).toContain('data-subtitle-backdrop="box"');
    expect(html).toContain('data-region="top"');
    expect(html).toContain('data-region="bottom"');
    expect(html).toContain('dir="auto"');
    expect(html).toContain('<i class="italic">Chapter One</i>');
    expect(html).toContain('<b class="font-bold">world</b><br/><u class="underline">again</u>');
    expect(html).toContain("left:40px;right:40px");
    expect(html).toContain("max(120px, calc(10px + var(--spacing-6)))");
  });

  it("marks both top and bottom cues with dir=auto for RTL punctuation", () => {
    const html = renderToStaticMarkup(
      <SubtitleCueGroup
        cues={[
          { key: "top:0:1:0", region: "top", nodes: [{ kind: "text", text: "مرحبا!" }] },
          { key: "bottom:0:1:1", region: "bottom", nodes: [{ kind: "text", text: "שלום!" }] },
        ]}
        style={{ size: "medium", color: "white", backdrop: "shadow" }}
      />,
    );

    expect(html.match(/dir="auto"/gu)).toHaveLength(2);
    expect(html).toContain("مرحبا!");
    expect(html).toContain("שלום!");
  });
});
