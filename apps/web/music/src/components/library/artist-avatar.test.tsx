import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, onTestFinished, vi } from "vitest";

const loadArtistAvatar = async () => {
  vi.stubEnv("VITE_PLATFORM_URL", "https://core.example");
  vi.stubEnv("VITE_MEDIA_BASE_URL", "https://media.example");
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });

  const { ArtistAvatar } = await import("./artist-avatar");

  return ArtistAvatar;
};

describe("ArtistAvatar", () => {
  it("renders a dedicated portrait with upper-center face-safe framing", async () => {
    const ArtistAvatar = await loadArtistAvatar();

    const html = renderToStaticMarkup(
      <ArtistAvatar
        artist={{
          id: "artist-1",
          name: "The Marías",
          artUrl: "/music/art/album-hash?t=1",
          portraitUrl: "/music/art/portrait-hash?t=2",
        }}
        size="lg"
      />,
    );

    expect(html).toContain('data-artist-avatar-kind="portrait"');
    expect(html).toContain("<img");
    expect(html).toContain("object-[50%_20%]");
    expect(html).toContain("https://media.example/music/art/portrait-hash?t=2");
  });

  it("falls back to centered album artwork when no dedicated portrait exists", async () => {
    const ArtistAvatar = await loadArtistAvatar();

    const html = renderToStaticMarkup(
      <ArtistAvatar
        artist={{
          id: "artist-2",
          name: "Bad Bunny",
          artUrl: "/music/art/album-hash?t=1",
          portraitUrl: null,
        }}
        size="md"
      />,
    );

    expect(html).toContain('data-artist-avatar-kind="album"');
    expect(html).toContain("<img");
    expect(html).toContain("object-center");
    expect(html).not.toContain("object-[50%_20%]");
    expect(html).toContain("https://media.example/music/art/album-hash?t=1");
  });

  it("renders uppercase monogram initials when neither portrait nor album art exists", async () => {
    const ArtistAvatar = await loadArtistAvatar();

    const marias = renderToStaticMarkup(
      <ArtistAvatar
        artist={{
          id: "artist-3",
          name: "The Marías",
          artUrl: null,
          portraitUrl: null,
        }}
        size="xl"
      />,
    );

    expect(marias).toContain('data-artist-avatar-kind="monogram"');
    expect(marias).not.toContain("<img");
    expect(marias).toContain(">M</span>");

    const badBunny = renderToStaticMarkup(
      <ArtistAvatar
        artist={{
          id: "artist-4",
          name: "Bad Bunny",
          artUrl: null,
          portraitUrl: null,
        }}
        size="xs"
      />,
    );

    expect(badBunny).toContain('data-artist-avatar-kind="monogram"');
    expect(badBunny).not.toContain("<img");
    expect(badBunny).toContain(">BB</span>");
  });
});
