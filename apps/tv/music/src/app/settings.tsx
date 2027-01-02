import { displayHost } from "@lar-media/mobile-core/server";
import { qualityName } from "@lar-media/music-core/playback-format";
import { FocusRow } from "@lar-media/tv-ui/controls";
import { ChangeServerRow, TvSettingsScreen } from "@lar-media/tv-ui/settings-screen";

import { nextStreamQuality } from "@/lib/shelves";
import { useTvPlayer } from "@/player/tv-player";
import { useTvSession } from "@/session/tv-session";

/** The person signed in on this TV, audio quality, and the server it uses. */
export default function MusicSettingsRoute() {
  const { settled, signOut, disconnect } = useTvSession();
  const { quality, setQuality } = useTvPlayer();

  if (settled === null || settled.kind !== "ready") return null;

  return (
    <TvSettingsScreen username={settled.user.username}>
      <FocusRow
        title="Audio quality"
        detail={qualityName(quality)}
        leadingIcon="sliders"
        preferredFocus
        onPress={() => setQuality(nextStreamQuality(quality))}
      />
      <ChangeServerRow host={displayHost(settled.server.mediaUrl)} onChangeServer={disconnect} />
      <FocusRow
        title={settled.mode === "shared" ? "Switch person" : "Sign out"}
        leadingIcon="log-out"
        onPress={() => {
          void signOut();
        }}
      />
    </TvSettingsScreen>
  );
}
