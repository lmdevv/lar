import { QrCode } from "lucide-react-native";

import { RequireAccess } from "@/components/settings/access";
import { NavGlyph } from "@/components/settings/nav-glyph";
import { SignInQr } from "@/components/settings/sign-in-qr";
import { Page } from "@/components/ui/page";

const TITLE = "Add a device";

/** Add a device: a QR code that signs another phone in as you, once, within 15 minutes. */
export default function Screen() {
  return (
    <RequireAccess capability="devices" title={TITLE}>
      {(me) => (
        <Page title={TITLE} bottom="plain" trailing={<NavGlyph icon={QrCode} />}>
          <SignInQr
            userId={me.userId}
            username={me.username}
            forbidden="Sign in with your password to add a device."
            hint="Scan this code with Lar on your other device."
          />
        </Page>
      )}
    </RequireAccess>
  );
}

export { RouteFailure as ErrorBoundary } from "@/components/settings/route-failure";
