import { TooltipProvider } from "@/components/ui/tooltip";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { averageOpaqueColor } from "@/lib/use-art-colors";
import {
  RadioStatusBadge,
  RadioTransportControl,
  radioStatusDisplay,
  type RadioBroadcast,
} from "./radio-controls";

const makeTransport = (
  overrides: Partial<Pick<RadioBroadcast, "status" | "error" | "toggle">> = {},
): Pick<RadioBroadcast, "status" | "error" | "toggle"> => ({
  error: null,
  status: "playing",
  toggle: () => Promise.resolve(),
  ...overrides,
});

describe("radioStatusDisplay", () => {
  it("maps every radio transport status to readable copy and tone", () => {
    expect(radioStatusDisplay("playing")).toEqual({
      label: "Live",
      detail: "Live broadcast",
      tone: "live",
    });
    expect(radioStatusDisplay("paused")).toEqual({
      label: "Paused",
      detail: "Live stream paused",
      tone: "paused",
    });
    expect(radioStatusDisplay("loading")).toEqual({
      label: "Connecting…",
      detail: "Connecting to stream…",
      tone: "connecting",
    });
    expect(radioStatusDisplay("buffering")).toEqual({
      label: "Connecting…",
      detail: "Connecting to stream…",
      tone: "connecting",
    });
    expect(radioStatusDisplay("error")).toEqual({
      label: "Offline",
      detail: "Stream unavailable",
      tone: "error",
    });
  });
});

describe("averageOpaqueColor", () => {
  it("ignores transparent pixels when averaging station logos", () => {
    const pixels = new Uint8ClampedArray([
      200, 40, 80, 255, 0, 0, 0, 0, 0, 0, 0, 0, 100, 20, 40, 255,
    ]);

    expect(averageOpaqueColor(pixels)).toBe("rgb(150 30 60)");
  });

  it("returns null for fully transparent image buffers", () => {
    const pixels = new Uint8ClampedArray([255, 255, 255, 0, 10, 20, 30, 0]);

    expect(averageOpaqueColor(pixels)).toBeNull();
  });
});

describe("RadioStatusBadge", () => {
  it("shows Preview only when the station is a preview", () => {
    const liveSaved = renderToStaticMarkup(
      <RadioStatusBadge status="playing" preview={false} surface="bar" />,
    );

    const livePreview = renderToStaticMarkup(
      <RadioStatusBadge status="playing" preview surface="fullscreen" />,
    );

    expect(liveSaved).toContain("Live");
    expect(liveSaved).not.toContain("Preview");
    expect(livePreview).toContain("Live");
    expect(livePreview).toContain("Preview");
  });
});

describe("RadioTransportControl", () => {
  it("shows Retry on error and Play/Pause otherwise without song controls", () => {
    const retry = renderToStaticMarkup(
      <TooltipProvider>
        <RadioTransportControl
          broadcast={makeTransport({ status: "error", error: "Can’t reach this station." })}
          surface="fullscreen"
        />
      </TooltipProvider>,
    );

    const paused = renderToStaticMarkup(
      <TooltipProvider>
        <RadioTransportControl broadcast={makeTransport({ status: "paused" })} surface="bar" />
      </TooltipProvider>,
    );

    const playing = renderToStaticMarkup(
      <TooltipProvider>
        <RadioTransportControl
          broadcast={makeTransport({ status: "playing" })}
          surface="fullscreen"
        />
      </TooltipProvider>,
    );

    expect(retry).toContain(">Retry<");
    expect(paused).toContain('aria-label="Play"');
    expect(playing).toContain('aria-label="Pause"');
    expect(playing).not.toMatch(/Seek|Shuffle|Repeat|Next|Previous/u);
  });
});
