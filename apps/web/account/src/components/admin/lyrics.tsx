import { usePlatform, usePlatformQuery } from "@lar-media/sdk/react";

import { useActions } from "./action";
import { Section, SwitchRow } from "./parts";

/**
 * Music's switch for LRCLIB lookups: it saves as it is flipped. Only owners and admins may read or
 * change it, so it shows only once the server answered.
 */
export function RemoteLyricsSetting() {
  const platform = usePlatform();
  const status = usePlatformQuery(platform.music.lyrics.status);
  const actions = useActions<"save">();

  if (status.status !== "success") return null;

  return (
    <RemoteLyricsView
      remote={status.data.remote}
      saving={actions.running === "save"}
      onChange={(remote) =>
        void actions.run(
          "save",
          () => platform.music.lyrics.configure({ remote }),
          remote ? "Lyrics lookups are on" : "Lyrics lookups are off",
        )
      }
    />
  );
}

/** Lyrics lookups on LRCLIB on or off, saved as the switch flips. */
export function RemoteLyricsView({
  remote,
  saving,
  onChange,
}: {
  readonly remote: boolean;
  readonly saving: boolean;
  readonly onChange: (remote: boolean) => void;
}) {
  return (
    <Section title="Lyrics">
      <SwitchRow
        label="Look up lyrics online"
        hint="Sends the title, artist, album, and length of songs without lyrics to LRCLIB."
        checked={remote}
        disabled={saving}
        onChange={onChange}
      />
    </Section>
  );
}
