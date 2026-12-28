import { usePlayer } from "@lar-media/player/react";
import type { StreamQuality } from "@lar-media/player/stream-quality";
import { Keys } from "@lar-media/ui/components/keys";
import { Segmented } from "@/components/ui/segmented";
import { useAppHotkeyList } from "@tanstack/react-hotkeys";
import { createFileRoute } from "@tanstack/react-router";
import { useTheme } from "next-themes";
import { Fragment } from "react";

import { SettingsHeader } from "@/components/settings/settings-ui";
import { shortcutSheet } from "@/lib/shortcut-sheet";

export const Route = createFileRoute("/_app/settings/playback")({ component: PlaybackSettings });

const THEMES = [
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
  { value: "system", label: "System" },
] as const;

type ThemeChoice = (typeof THEMES)[number]["value"];

const QUALITIES = [
  { value: "lossless", label: "Lossless" },
  { value: "high", label: "High" },
  { value: "data-saver", label: "Data saver" },
] as const satisfies ReadonlyArray<{ value: StreamQuality; label: string }>;

const QUALITY_NOTES: Record<StreamQuality, string> = {
  lossless: "FLAC for lossless files, gapless where the browser supports it.",
  high: "AAC 256 kbps, gapless where the browser supports it.",
  "data-saver": "About 60 MB an hour or less, for slow or metered connections.",
};

const toChoice = (theme: string | undefined): ThemeChoice =>
  THEMES.find((option) => option.value === theme)?.value ?? "system";

function PlaybackSettings() {
  const { theme, setTheme } = useTheme();
  const { quality, setQuality, engine } = usePlayer();

  const shortcuts = shortcutSheet(useAppHotkeyList().map(({ appHotkey }) => appHotkey));

  return (
    <div className="flex max-w-180 flex-col gap-7">
      <SettingsHeader
        title="Playback"
        lead="Applies to this browser. Each device remembers its own choice."
      />
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-border pb-6">
        <div className="flex flex-col gap-0.5">
          <span className="font-sans text-base/sm font-semibold text-text">Appearance</span>
          <span className="font-sans text-sm/xs text-text-muted">
            Now Playing always uses the album's colors.
          </span>
        </div>
        <Segmented
          label="Appearance"
          value={toChoice(theme)}
          options={THEMES}
          onChange={setTheme}
        />
      </div>
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-border pb-6">
        <div className="flex flex-col gap-0.5">
          <span className="font-sans text-base/sm font-semibold text-text">Streaming quality</span>
          <span className="font-sans text-sm/xs text-text-muted">
            {QUALITY_NOTES[quality]} Applies from the next song.
          </span>
          <span className="font-mono text-xs/xs tracking-mono text-text-muted uppercase">
            {engine === "mse" ? "Gapless engine" : "Standard engine"}
          </span>
        </div>
        <Segmented
          label="Streaming quality"
          value={quality}
          options={QUALITIES}
          onChange={setQuality}
        />
      </div>
      <div className="flex flex-col gap-3">
        <span className="font-sans text-base/sm font-semibold text-text">Keyboard shortcuts</span>
        {shortcuts.map(({ group, rows }) => (
          <section key={group} aria-label={group} className="flex flex-col pt-3">
            <h3 className="font-mono text-xs/xs tracking-mono text-text-muted uppercase">
              {group}
            </h3>
            <dl className="flex flex-col">
              {rows.map(({ name, hotkeys }) => (
                <div
                  key={name}
                  className="flex h-row items-center justify-between gap-4 border-b border-border"
                >
                  <dt className="font-sans text-base/sm text-text">{name}</dt>
                  <dd className="flex items-center gap-2 font-sans text-sm/xs text-text-muted">
                    {hotkeys.map((hotkey, index) => (
                      <Fragment key={index}>
                        {index === 0 ? null : <span>or</span>}
                        <Keys hotkey={hotkey} />
                      </Fragment>
                    ))}
                  </dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
    </div>
  );
}
