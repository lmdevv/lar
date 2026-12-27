import { usePlatform, usePlatformQuery } from "@lar-media/sdk/react";
import { Button } from "@lar-media/ui/components/button";
import { TextField } from "@lar-media/ui/components/text-field";
import { useState } from "react";

import { useActions } from "./action";
import { Muted, Section, SwitchRow } from "./parts";

type KeyProvider = "audioDb" | "fanart";

const PROVIDER_NAMES: Readonly<Record<KeyProvider, string>> = {
  audioDb: "TheAudioDB",
  fanart: "Fanart.tv",
};

/** Formats active remote artwork lookup counts for the admin status line. */
const activeJobsText = (runningJobs: number, queuedJobs: number): string => {
  const parts: Array<string> = [];

  if (runningJobs > 0) parts.push(`${String(runningJobs)} running`);

  if (queuedJobs > 0) parts.push(`${String(queuedJobs)} queued`);

  return `Active artwork lookups: ${parts.join(" · ")}`;
};

/**
 * Music's settings for remote artist portraits and hero banners: toggle, missing-artwork backfill,
 * live job counts, and optional TheAudioDB / Fanart.tv API keys. Only owners and admins may read
 * or change it, so it shows only once the server answers.
 */
export function RemoteArtistArtworkSetting() {
  const platform = usePlatform();
  const status = usePlatformQuery(platform.music.artists.artworkStatus);
  const actions = useActions<"toggle" | "backfill" | KeyProvider>();

  if (status.status !== "success") return null;

  const { remote, hasAudioDbApiKey, hasFanartApiKey, queuedJobs, runningJobs } = status.data;

  const setKey = async (provider: KeyProvider, key: string | null): Promise<boolean> => {
    const saved = await actions.run(
      provider,
      () =>
        platform.music.artists.configureArtwork(
          provider === "audioDb" ? { remote, audioDbApiKey: key } : { remote, fanartApiKey: key },
        ),
      `${key === null ? "Cleared" : "Saved"} ${PROVIDER_NAMES[provider]} API key`,
    );

    return saved !== undefined;
  };

  return (
    <RemoteArtistArtworkView
      remote={remote}
      hasAudioDbApiKey={hasAudioDbApiKey}
      hasFanartApiKey={hasFanartApiKey}
      queuedJobs={queuedJobs}
      runningJobs={runningJobs}
      busy={actions.running !== null}
      onToggleRemote={(next) =>
        void actions.run(
          "toggle",
          () => platform.music.artists.configureArtwork({ remote: next }),
          next ? "Artist artwork lookups are on" : "Artist artwork lookups are off",
        )
      }
      onBackfill={() =>
        void actions.run(
          "backfill",
          () => platform.music.artists.backfillArtwork({}),
          "Artist artwork backfill queued",
        )
      }
      onSetKey={setKey}
    />
  );
}

/** Props for {@link RemoteArtistArtworkView}. */
export interface RemoteArtistArtworkViewProps {
  readonly remote: boolean;
  readonly hasAudioDbApiKey: boolean;
  readonly hasFanartApiKey: boolean;
  readonly queuedJobs: number;
  readonly runningJobs: number;
  readonly busy: boolean;
  readonly onToggleRemote: (remote: boolean) => void;
  readonly onBackfill: () => void;
  /** Saves a provider's key, or clears it for null; answers whether the server took it. */
  readonly onSetKey: (provider: KeyProvider, key: string | null) => Promise<boolean>;
}

/** Remote artist artwork toggle, backfill action, active lookup status, and optional provider keys. */
export function RemoteArtistArtworkView({
  remote,
  hasAudioDbApiKey,
  hasFanartApiKey,
  queuedJobs,
  runningJobs,
  busy,
  onToggleRemote,
  onBackfill,
  onSetKey,
}: RemoteArtistArtworkViewProps) {
  const activeCount = queuedJobs + runningJobs;

  return (
    <Section title="Artist artwork">
      <div className="flex flex-col gap-4 md:max-w-120">
        <SwitchRow
          label="Look up artist artwork online"
          hint="Fetches artist portraits and hero banners from Deezer, MusicBrainz/Wikimedia, and TheAudioDB."
          checked={remote}
          disabled={busy}
          onChange={onToggleRemote}
        />

        <div className="flex flex-wrap items-center gap-3">
          <Button
            type="button"
            variant="raised"
            size="xs"
            disabled={!remote || busy}
            onClick={onBackfill}
          >
            Backfill missing artwork
          </Button>
          {activeCount > 0 ? <Muted>{activeJobsText(runningJobs, queuedJobs)}</Muted> : null}
        </div>

        <details>
          <summary className="cursor-pointer font-sans text-label/label font-medium text-text select-none">
            Optional banner provider keys
          </summary>
          <div className="flex flex-col gap-4 pt-3">
            <ProviderKeyForm
              provider="audioDb"
              configured={hasAudioDbApiKey}
              busy={busy}
              onSetKey={onSetKey}
            />
            <ProviderKeyForm
              provider="fanart"
              configured={hasFanartApiKey}
              busy={busy}
              onSetKey={onSetKey}
            />
          </div>
        </details>
      </div>
    </Section>
  );
}

/** One provider's key: written here and never read back, so the draft empties once it is saved. */
function ProviderKeyForm({
  provider,
  configured,
  busy,
  onSetKey,
}: {
  readonly provider: KeyProvider;
  readonly configured: boolean;
  readonly busy: boolean;
  readonly onSetKey: RemoteArtistArtworkViewProps["onSetKey"];
}) {
  const [draft, setDraft] = useState("");
  const label = `${PROVIDER_NAMES[provider]} API key`;
  const key = draft.trim();

  const save = async (): Promise<void> => {
    if (await onSetKey(provider, key)) setDraft("");
  };

  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault();

        if (key !== "" && !busy) void save();
      }}
    >
      <TextField
        label={label}
        type="password"
        autoComplete="off"
        placeholder={configured ? "Enter a new key to replace" : "Optional API key"}
        value={draft}
        disabled={busy}
        labelAction={
          configured ? (
            <span className="rounded-full bg-surface-raised px-2 py-0.5 font-mono text-caption/caption text-text-muted">
              Configured
            </span>
          ) : undefined
        }
        onChange={(event) => setDraft(event.target.value)}
      />
      <div className="flex items-center gap-2">
        <Button
          type="submit"
          variant="raised"
          size="xs"
          disabled={busy || key === ""}
          aria-label={`Save ${label}`}
        >
          Save
        </Button>
        {configured ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={busy}
            aria-label={`Clear ${label}`}
            onClick={() => void onSetKey(provider, null)}
          >
            Clear
          </Button>
        ) : null}
      </div>
    </form>
  );
}
