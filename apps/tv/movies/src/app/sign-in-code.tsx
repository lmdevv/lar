import { TvDeviceCodeScreen } from "@lar-media/tv-ui/device-code-screen";

import { useTvSession } from "@/session/tv-session";

/** Primary Apple TV QR and device-code sign-in screen. */
export default function SignInCodeRoute() {
  const { settled, signIns, disconnect } = useTvSession();

  if (settled === null || settled.kind !== "signedOut" || signIns === null) return null;

  return (
    <TvDeviceCodeScreen
      appName="Lar Movies"
      mediaUrl={settled.server.mediaUrl}
      startDeviceSignIn={signIns.startDeviceSignIn}
      onChangeServer={disconnect}
    />
  );
}
