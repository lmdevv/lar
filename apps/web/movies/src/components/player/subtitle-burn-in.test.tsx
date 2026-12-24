import { KeyHint } from "@lar-media/ui/components/key-hint";
import { Children, isValidElement } from "react";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { SubtitleBurnInControl, subtitleBurnInState } from "./subtitle-burn-in";
import type { SubtitleBurnInState } from "./subtitle-burn-in";

interface ButtonProps {
  readonly onClick?: (event: { readonly preventDefault: () => void }) => void;
}

interface KeyHintProps {
  readonly label?: string;
}

const findButtonProps = (node: ReactNode): ButtonProps | null => {
  if (isValidElement<ButtonProps>(node) && node.type === "button") return node.props;

  if (!isValidElement<{ readonly children?: ReactNode }>(node)) return null;

  for (const child of Children.toArray(node.props.children)) {
    const found = findButtonProps(child);

    if (found !== null) return found;
  }

  return null;
};

const findTooltipLabel = (node: ReactNode): string | undefined => {
  if (isValidElement<KeyHintProps>(node) && node.type === KeyHint) return node.props.label;

  return undefined;
};

describe("subtitleBurnInState", () => {
  it("hides when no subtitle track is selected", () => {
    expect(
      subtitleBurnInState({
        track: null,
        requested: false,
        loadedBurnedIn: false,
      }),
    ).toStrictEqual({ kind: "hidden" });
  });

  it("marks bitmap and styled ASS/SSA tracks as required", () => {
    expect(
      subtitleBurnInState({
        track: { kind: "bitmap", codec: "hdmv_pgs_subtitle" },
        requested: true,
        loadedBurnedIn: true,
      }),
    ).toStrictEqual({ kind: "required", reason: "image" });

    expect(
      subtitleBurnInState({
        track: { kind: "text", codec: "ass" },
        requested: true,
        loadedBurnedIn: true,
      }),
    ).toStrictEqual({ kind: "required", reason: "styled" });

    expect(
      subtitleBurnInState({
        track: { kind: "text", codec: "ssa" },
        requested: true,
        loadedBurnedIn: false,
      }),
    ).toStrictEqual({ kind: "required", reason: "styled" });
  });

  it("derives toggle checked and pending states for plain text tracks", () => {
    const srt = { kind: "text", codec: "subrip" } as const;

    expect(
      subtitleBurnInState({ track: srt, requested: false, loadedBurnedIn: false }),
    ).toStrictEqual({ kind: "toggle", checked: false, pending: null });

    expect(
      subtitleBurnInState({ track: srt, requested: true, loadedBurnedIn: false }),
    ).toStrictEqual({ kind: "toggle", checked: true, pending: "burning" });

    expect(
      subtitleBurnInState({ track: srt, requested: true, loadedBurnedIn: true }),
    ).toStrictEqual({ kind: "toggle", checked: true, pending: null });

    expect(
      subtitleBurnInState({ track: srt, requested: false, loadedBurnedIn: true }),
    ).toStrictEqual({ kind: "toggle", checked: false, pending: "unburning" });
  });
});

describe("SubtitleBurnInControl", () => {
  it("renders nothing when hidden", () => {
    expect(
      renderToStaticMarkup(
        <SubtitleBurnInControl state={{ kind: "hidden" }} onToggle={() => undefined} />,
      ),
    ).toBe("");
  });

  it("renders non-toggleable indicator buttons for required bitmap and styled tracks", () => {
    const toggled: Array<boolean> = [];

    const bitmapElement = SubtitleBurnInControl({
      state: { kind: "required", reason: "image" },
      onToggle: (burn) => {
        toggled.push(burn);
      },
    });

    const bitmapHtml = renderToStaticMarkup(bitmapElement);

    expect(bitmapHtml).toContain('data-slot="subtitle-burn-in"');
    expect(bitmapHtml).toContain('aria-disabled="true"');
    expect(bitmapHtml).toContain('aria-pressed="true"');
    expect(bitmapHtml).toContain('aria-label="Burned into video · required for image subtitles"');
    expect(findTooltipLabel(bitmapElement)).toBe(
      "Burned into video · required for image subtitles",
    );

    const styledElement = SubtitleBurnInControl({
      state: { kind: "required", reason: "styled" },
      onToggle: (burn) => {
        toggled.push(burn);
      },
    });

    const styledHtml = renderToStaticMarkup(styledElement);

    expect(styledHtml).toContain('aria-disabled="true"');
    expect(styledHtml).toContain('aria-label="Burned into video · required for styled subtitles"');
    expect(findTooltipLabel(styledElement)).toBe(
      "Burned into video · required for styled subtitles",
    );

    findButtonProps(bitmapElement)?.onClick?.({ preventDefault: () => undefined });
    expect(toggled).toStrictEqual([]);
  });

  it.each<{
    readonly label: string;
    readonly state: Extract<SubtitleBurnInState, { readonly kind: "toggle" }>;
    readonly expectedTooltip: string;
    readonly expectedPressed: "true" | "false";
    readonly expectedPulse: boolean;
  }>([
    {
      label: "toggle off",
      state: { kind: "toggle", checked: false, pending: null },
      expectedTooltip: "Burn into video",
      expectedPressed: "false",
      expectedPulse: false,
    },
    {
      label: "burning pending",
      state: { kind: "toggle", checked: true, pending: "burning" },
      expectedTooltip: "Burning into video…",
      expectedPressed: "true",
      expectedPulse: true,
    },
    {
      label: "burned active",
      state: { kind: "toggle", checked: true, pending: null },
      expectedTooltip: "Stop burning into video",
      expectedPressed: "true",
      expectedPulse: false,
    },
    {
      label: "unburning pending",
      state: { kind: "toggle", checked: false, pending: "unburning" },
      expectedTooltip: "Switching back…",
      expectedPressed: "false",
      expectedPulse: true,
    },
  ])(
    "renders $label with pressed state, stable accessible label, and tooltip",
    ({ state, expectedTooltip, expectedPressed, expectedPulse }) => {
      const element = SubtitleBurnInControl({ state, onToggle: () => undefined });
      const html = renderToStaticMarkup(element);

      expect(html).toContain('data-slot="subtitle-burn-in"');
      expect(html).toContain('aria-label="Burn subtitles into video"');
      expect(html).toContain(`aria-pressed="${expectedPressed}"`);
      expect(html).not.toContain('aria-disabled="true"');
      expect(findTooltipLabel(element)).toBe(expectedTooltip);

      if (expectedPulse) expect(html).toContain("animate-pulse");
      else expect(html).not.toContain("animate-pulse");
    },
  );

  it("toggles burn-in on and off when clicked", () => {
    const toggled: Array<boolean> = [];

    const offElement = SubtitleBurnInControl({
      state: { kind: "toggle", checked: false, pending: null },
      onToggle: (burn) => {
        toggled.push(burn);
      },
    });

    const onElement = SubtitleBurnInControl({
      state: { kind: "toggle", checked: true, pending: null },
      onToggle: (burn) => {
        toggled.push(burn);
      },
    });

    findButtonProps(offElement)?.onClick?.({ preventDefault: () => undefined });
    findButtonProps(onElement)?.onClick?.({ preventDefault: () => undefined });
    expect(toggled).toEqual([true, false]);
  });

  it("renders labeled touch chips when variant is chip", () => {
    const offHtml = renderToStaticMarkup(
      <SubtitleBurnInControl
        variant="chip"
        state={{ kind: "toggle", checked: false, pending: null }}
        onToggle={() => undefined}
      />,
    );

    expect(offHtml).toContain('aria-label="Burn subtitles into video"');
    expect(offHtml).toContain('aria-pressed="false"');
    expect(offHtml).toContain(">Burn<");

    const onHtml = renderToStaticMarkup(
      <SubtitleBurnInControl
        variant="chip"
        state={{ kind: "toggle", checked: true, pending: null }}
        onToggle={() => undefined}
      />,
    );

    expect(onHtml).toContain('aria-pressed="true"');
    expect(onHtml).toContain(">Burned<");

    const requiredHtml = renderToStaticMarkup(
      <SubtitleBurnInControl
        variant="chip"
        state={{ kind: "required", reason: "image" }}
        onToggle={() => undefined}
      />,
    );

    expect(requiredHtml).toContain('aria-disabled="true"');
    expect(requiredHtml).toContain("Burned · Image");
  });
});
