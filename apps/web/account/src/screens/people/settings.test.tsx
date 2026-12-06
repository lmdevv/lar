import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type { ActionStatus } from "./action";
import { button } from "./fixtures";
import { PlaybackSection, SharedDevicesSection } from "./settings";
import type { Settings } from "./settings";

const noop = (): void => undefined;

const IDLE: ActionStatus = { kind: "idle" };

const SETTINGS: Settings = {
  user: {
    subtitleLanguage: "fr",
    audioLanguage: null,
    subtitleStyle: { size: "large", color: "yellow", backdrop: "box" },
    autoplay: true,
    explicitFilter: false,
    crossfade: 4,
    gapless: true,
  },
  device: { streamQuality: "high", downloadQuality: "standard", volume: 0.37 },
};

const selected = (html: string): ReadonlyArray<string> =>
  [...html.matchAll(/<option[^>]*selected=""[^>]*>([^<]*)<\/option>/gu)].map(
    (match) => match[1] ?? "",
  );

const renderListing = (kid: boolean): string =>
  renderToStaticMarkup(<SharedDevicesSection kid={kid} status={IDLE} onList={noop} />);

describe("SharedDevicesSection", () => {
  it("tells a kid an admin decides, with nothing to press, and gives an adult the buttons", () => {
    const html = renderListing(true);

    expect(html).toContain("An admin decides whether you show on shared devices.");
    expect(html).not.toContain("<button");
    expect(button(renderListing(false), "Show me").disabled).toBe(false);
  });
});

const renderPlayback = (settings: Settings): string =>
  renderToStaticMarkup(<PlaybackSection settings={settings} status={IDLE} onChange={noop} />);

describe("PlaybackSection", () => {
  it("shows each setting's value, grouped by whether it follows the person", () => {
    const html = renderPlayback(SETTINGS);

    expect(html).toContain("These follow you to every device.");
    expect(html).toContain("These stay on this browser.");
    expect(selected(html)).toEqual([
      "French",
      "The file&#x27;s own",
      "Large",
      "Yellow",
      "Box",
      "4 s",
      "High, 1080p",
      "Standard",
      "37%",
    ]);
    expect(html.match(/role="switch"[^>]*aria-checked="true"/gu)?.length).toBe(2);
  });

  it("leaves out device settings for a session on no device", () => {
    expect(renderPlayback(SETTINGS)).toContain("On this device");
    expect(renderPlayback({ ...SETTINGS, device: null })).not.toContain("On this device");
  });
});
