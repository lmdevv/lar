import { NavHeader } from "@/components/ui/nav-header";
import { Screen } from "@/components/ui/screen";
import { Text } from "@/components/ui/text";
import { SignInQr } from "@/components/sign-in-qr";
import { useMe } from "@/session/me";

/** Add a Device: a QR code that signs another phone in as this person, once, within 15 minutes. */
export default function AddDevice() {
  const me = useMe();

  return (
    <Screen readable scroll header={<NavHeader title="Add a Device" fallback="/you" />}>
      <Text variant="subheading" className="mt-12">
        Scan this code with Lar on your other device.
      </Text>
      <SignInQr
        userId={me.userId}
        username={me.username}
        forbidden="Sign in with your password to add a device."
      />
    </Screen>
  );
}
