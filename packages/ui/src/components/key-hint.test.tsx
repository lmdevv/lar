import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { KeyHint, KeyHintProvider } from "./key-hint";

describe("KeyHint", () => {
  it("sets aria-keyshortcuts on its trigger for single and alternative hotkeys", () => {
    const single = renderToStaticMarkup(
      <KeyHint hotkey="P" label="Picture in picture">
        <button type="button">PiP</button>
      </KeyHint>,
    );

    expect(single).toContain('aria-keyshortcuts="P"');

    const withAlt = renderToStaticMarkup(
      <KeyHint hotkey="Space" alternatives={["K"]} label="Play">
        <button type="button">Play</button>
      </KeyHint>,
    );

    expect(withAlt).toContain('aria-keyshortcuts="Space K"');
  });

  it("omits sequences from aria-keyshortcuts while keeping non-sequence alternatives", () => {
    const sequenceOnly = renderToStaticMarkup(
      <KeyHint hotkey={["G", "H"]} label="Home">
        <button type="button">Home</button>
      </KeyHint>,
    );

    expect(sequenceOnly).not.toContain("aria-keyshortcuts");

    const mixed = renderToStaticMarkup(
      <KeyHint hotkey={["G", "H"]} alternatives={["H"]} label="Home">
        <button type="button">Home</button>
      </KeyHint>,
    );

    expect(mixed).toContain('aria-keyshortcuts="H"');
  });

  it("keeps its trigger intact when disabled", () => {
    const html = renderToStaticMarkup(
      <KeyHint hotkey="S" label="Sleep timer" side="bottom" className="dark" disabled>
        <button type="button">Sleep timer</button>
      </KeyHint>,
    );

    expect(html).toContain('aria-keyshortcuts="S"');
    expect(html).toContain(">Sleep timer</button>");
    expect(html).not.toContain('disabled=""');
  });
});

describe("KeyHintProvider", () => {
  it("renders its children", () => {
    const html = renderToStaticMarkup(
      <KeyHintProvider>
        <KeyHint hotkey="M" label="Mute">
          <button type="button">Mute</button>
        </KeyHint>
      </KeyHintProvider>,
    );

    expect(html).toContain('aria-keyshortcuts="M"');
    expect(html).toContain(">Mute</button>");
  });
});
