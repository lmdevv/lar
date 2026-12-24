import { Switch } from "@lar-media/ui/components/switch";
import { Children, isValidElement } from "react";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { SubtitleBurnInControl, subtitleBurnInState } from "./subtitle-burn-in";
import type { SubtitleBurnInState } from "./subtitle-burn-in";

interface SwitchElementProps {
  readonly checked?: boolean;
  readonly onCheckedChange?: (checked: boolean) => void;
}

const findSwitchProps = (node: ReactNode): SwitchElementProps | null => {
  if (isValidElement<SwitchElementProps>(node) && node.type === Switch) {
    return node.props;
  }

  if (!isValidElement<{ readonly children?: ReactNode }>(node)) return null;

  for (const child of Children.toArray(node.props.children)) {
    const found = findSwitchProps(child);

    if (found !== null) return found;
  }

  return null;
};

describe("subtitleBurnInState", () => {
  it("hides when no subtitle track is selected", () => {
    expect(
      subtitleBurnInState({
        track: null,
        requested: false,
        loadedBurnedIn: false,
        casting: false,
      }),
    ).toStrictEqual({ kind: "hidden" });
  });

  it("marks bitmap and styled ASS/SSA tracks as required", () => {
    expect(
      subtitleBurnInState({
        track: { kind: "bitmap", codec: "hdmv_pgs_subtitle" },
        requested: true,
        loadedBurnedIn: true,
        casting: false,
      }),
    ).toStrictEqual({ kind: "required", reason: "image" });

    expect(
      subtitleBurnInState({
        track: { kind: "text", codec: "ass" },
        requested: true,
        loadedBurnedIn: true,
        casting: false,
      }),
    ).toStrictEqual({ kind: "required", reason: "styled" });

    expect(
      subtitleBurnInState({
        track: { kind: "text", codec: "ssa" },
        requested: true,
        loadedBurnedIn: false,
        casting: false,
      }),
    ).toStrictEqual({ kind: "required", reason: "styled" });
  });

  it("derives toggle checked, pending, and casting states for plain text tracks", () => {
    const srt = { kind: "text", codec: "subrip" } as const;

    expect(
      subtitleBurnInState({ track: srt, requested: false, loadedBurnedIn: false, casting: false }),
    ).toStrictEqual({ kind: "toggle", checked: false, pending: null, casting: false });

    expect(
      subtitleBurnInState({ track: srt, requested: true, loadedBurnedIn: false, casting: false }),
    ).toStrictEqual({ kind: "toggle", checked: true, pending: "burning", casting: false });

    expect(
      subtitleBurnInState({ track: srt, requested: true, loadedBurnedIn: true, casting: false }),
    ).toStrictEqual({ kind: "toggle", checked: true, pending: null, casting: false });

    expect(
      subtitleBurnInState({ track: srt, requested: false, loadedBurnedIn: true, casting: false }),
    ).toStrictEqual({ kind: "toggle", checked: false, pending: "unburning", casting: false });

    expect(
      subtitleBurnInState({ track: srt, requested: false, loadedBurnedIn: false, casting: true }),
    ).toStrictEqual({ kind: "toggle", checked: false, pending: null, casting: true });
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

  it("renders read-only notices without a switch for required bitmap and styled tracks", () => {
    const bitmapHtml = renderToStaticMarkup(
      <SubtitleBurnInControl
        state={{ kind: "required", reason: "image" }}
        onToggle={() => undefined}
      />,
    );

    expect(bitmapHtml).toContain("Burned into video");
    expect(bitmapHtml).toContain("Required for image subtitles");
    expect(bitmapHtml).not.toContain('role="switch"');

    const styledHtml = renderToStaticMarkup(
      <SubtitleBurnInControl
        state={{ kind: "required", reason: "styled" }}
        onToggle={() => undefined}
      />,
    );

    expect(styledHtml).toContain("Burned into video");
    expect(styledHtml).toContain("Required for styled subtitles");
    expect(styledHtml).not.toContain('role="switch"');
  });

  it.each<{
    readonly label: string;
    readonly state: Extract<SubtitleBurnInState, { readonly kind: "toggle" }>;
    readonly expectedDetail: string;
    readonly expectedChecked: "true" | "false";
  }>([
    {
      label: "toggle off",
      state: { kind: "toggle", checked: false, pending: null, casting: false },
      expectedDetail: "Rendered by player",
      expectedChecked: "false",
    },
    {
      label: "burning pending",
      state: { kind: "toggle", checked: true, pending: "burning", casting: false },
      expectedDetail: "Burning into video…",
      expectedChecked: "true",
    },
    {
      label: "burned active",
      state: { kind: "toggle", checked: true, pending: null, casting: false },
      expectedDetail: "Burned into video · transcoding",
      expectedChecked: "true",
    },
    {
      label: "unburning pending",
      state: { kind: "toggle", checked: false, pending: "unburning", casting: false },
      expectedDetail: "Switching back…",
      expectedChecked: "false",
    },
    {
      label: "casting unburned",
      state: { kind: "toggle", checked: false, pending: null, casting: true },
      expectedDetail: "Rendered on TV",
      expectedChecked: "false",
    },
  ])(
    "renders $label with switch state and status copy",
    ({ state, expectedDetail, expectedChecked }) => {
      const html = renderToStaticMarkup(
        <SubtitleBurnInControl state={state} onToggle={() => undefined} />,
      );

      expect(html).toContain("Burn into video");
      expect(html).toContain(expectedDetail);
      expect(html).toContain('role="switch"');
      expect(html).toContain('aria-label="Burn into video"');
      expect(html).toContain(`aria-checked="${expectedChecked}"`);
      expect(html).not.toContain('aria-disabled="true"');
    },
  );

  it("wires the switch onCheckedChange callback directly to onToggle", () => {
    const toggled: Array<boolean> = [];
    let captured: ReactNode = null;

    function Probe() {
      const element = SubtitleBurnInControl({
        state: { kind: "toggle", checked: false, pending: null, casting: false },
        onToggle: (burn) => {
          toggled.push(burn);
        },
      });

      captured = element;

      return element;
    }

    renderToStaticMarkup(<Probe />);

    const switchProps = findSwitchProps(captured);

    expect(switchProps?.checked).toBe(false);
    switchProps?.onCheckedChange?.(true);
    switchProps?.onCheckedChange?.(false);
    expect(toggled).toEqual([true, false]);
  });
});
