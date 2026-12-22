import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, onTestFinished, vi } from "vitest";

it("replaces the radio glyph so it cannot show through a transparent station logo", async () => {
  vi.stubEnv("VITE_PLATFORM_URL", "https://core.example");
  vi.stubEnv("VITE_MEDIA_BASE_URL", "https://media.example");
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const { StationArt } = await import("./stations");

  const logo =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNgAAIAAAUAAen63NgAAAAASUVORK5CYII=";

  const image = renderToStaticMarkup(<StationArt name="Aurora" artUrl={logo} />);
  const fallback = renderToStaticMarkup(<StationArt name="Aurora" artUrl={null} />);

  expect(image).toContain(`<img src="${logo}" alt=""`);
  expect(image).not.toContain("<svg");
  expect(fallback).toContain("<svg");
  expect(fallback).not.toContain("<img");
});

it("keeps tiny favicons as centered emblems in cover views and avoids cropping wide wordmarks", async () => {
  vi.stubEnv("VITE_PLATFORM_URL", "https://core.example");
  vi.stubEnv("VITE_MEDIA_BASE_URL", "https://media.example");
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const { stationArtFit } = await import("./stations");

  expect(stationArtFit(true, 32, 32)).toBe("emblem");
  expect(stationArtFit(true, 48, 48)).toBe("emblem");
  expect(stationArtFit(false, 32, 32)).toBe("cover");
  expect(stationArtFit(true, 129, 129)).toBe("cover");
  expect(stationArtFit(true, 512, 252)).toBe("cover");
  expect(stationArtFit(true, 512, 160)).toBe("contain");
});
