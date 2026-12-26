import { displayHost } from "@lar-media/mobile-core/server";
import { FocusRow } from "@lar-media/tv-ui/controls";
import { ChangeServerRow, TvSettingsScreen } from "@lar-media/tv-ui/settings-screen";

import { useTvSession } from "@/session/tv-session";

/** The person signed in on this TV, and the server it uses. */
export default function SettingsRoute() {
  const { settled, signOut, disconnect } = useTvSession();

  if (settled === null || settled.kind !== "ready") return null;

  return (
    <TvSettingsScreen username={settled.user.username}>
      <ChangeServerRow
        host={displayHost(settled.server.mediaUrl)}
        preferredFocus
        onChangeServer={disconnect}
      />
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
