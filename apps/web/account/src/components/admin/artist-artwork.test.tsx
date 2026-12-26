import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { RemoteArtistArtworkView } from "./artist-artwork";
import type { RemoteArtistArtworkViewProps } from "./artist-artwork";
import { disabledButton, noop, textOf } from "./testing";

const view = (overrides: Partial<RemoteArtistArtworkViewProps> = {}) => (
  <RemoteArtistArtworkView
    remote={true}
    hasAudioDbApiKey={false}
    hasFanartApiKey={false}
    queuedJobs={0}
    runningJobs={0}
    busy={false}
    onToggleRemote={noop}
    onBackfill={noop}
    onSetKey={async () => true}
    {...overrides}
  />
);

describe("RemoteArtistArtworkView", () => {
  it("names the section, switch, and lookup providers", () => {
    const text = textOf(view());

    expect(text).toContain("Artist artwork");
    expect(text).toContain(
      "Look up artist artwork online Fetches artist portraits and hero banners from Deezer, MusicBrainz/Wikimedia, and TheAudioDB.",
    );
  });

  it("reflects the remote toggle state and holds the switch while busy", () => {
    expect(renderToStaticMarkup(view({ remote: true }))).toContain('aria-checked="true"');
    expect(renderToStaticMarkup(view({ remote: false }))).toContain('aria-checked="false"');
    expect(renderToStaticMarkup(view({ busy: true }))).toContain('aria-disabled="true"');
    expect(renderToStaticMarkup(view({ busy: false }))).not.toContain('aria-disabled="true"');
  });

  it("disables backfill when remote lookups are off or an action is busy", () => {
    expect(disabledButton(view({ remote: false }), "Backfill missing artwork")).toBe(true);
    expect(disabledButton(view({ remote: true, busy: true }), "Backfill missing artwork")).toBe(
      true,
    );
    expect(disabledButton(view({ remote: true, busy: false }), "Backfill missing artwork")).toBe(
      false,
    );
  });

  it("shows active job counts only when lookups are queued or running", () => {
    expect(textOf(view({ queuedJobs: 0, runningJobs: 0 }))).not.toContain("Active artwork lookups");
    expect(textOf(view({ runningJobs: 2, queuedJobs: 5 }))).toContain(
      "Active artwork lookups: 2 running · 5 queued",
    );
    expect(textOf(view({ runningJobs: 0, queuedJobs: 3 }))).toContain(
      "Active artwork lookups: 3 queued",
    );
  });

  it("marks configured provider API keys and exposes clear controls", () => {
    const unconfigured = textOf(view({ hasAudioDbApiKey: false, hasFanartApiKey: false }));

    expect(unconfigured).not.toContain("Configured");
    expect(unconfigured).not.toContain("Clear");

    const configured = textOf(view({ hasAudioDbApiKey: true, hasFanartApiKey: true }));

    expect(configured).toContain("TheAudioDB API key Configured");
    expect(configured).toContain("Fanart.tv API key Configured");

    const markup = renderToStaticMarkup(view({ hasAudioDbApiKey: true }));

    expect(markup).toContain('aria-label="Clear TheAudioDB API key"');
    expect(markup).not.toContain('aria-label="Clear Fanart.tv API key"');
  });
});
