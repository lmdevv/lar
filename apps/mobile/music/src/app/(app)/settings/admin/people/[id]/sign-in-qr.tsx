import { QrCode } from "lucide-react-native";

import { usePerson } from "@/components/admin/data";
import { usePersonParam } from "@/components/admin/params";
import { RequireAccess } from "@/components/settings/access";
import { NavGlyph } from "@/components/settings/nav-glyph";
import { SignInQr } from "@/components/settings/sign-in-qr";
import { Page } from "@/components/ui/page";
import type { UserId } from "@lar-media/music-core/ids";
import { personName } from "@/lib/people";

/** A person's sign-in QR code, which signs a phone in as them once within 15 minutes. */
function PersonSignInQr({ id }: { readonly id: UserId | null }) {
  const person = usePerson(id);

  return (
    <Page
      title={person === undefined || person === null ? "Sign-in QR code" : personName(person)}
      bottom="plain"
      trailing={<NavGlyph icon={QrCode} />}
    >
      {person === undefined || person === null ? null : (
        <SignInQr
          userId={person.userId}
          username={person.username}
          forbidden={`You can’t sign in ${person.username}.`}
        />
      )}
    </Page>
  );
}

export default function Screen() {
  const id = usePersonParam();

  return (
    <RequireAccess capability="admin" title="Sign-in QR code">
      {() => <PersonSignInQr id={id} />}
    </RequireAccess>
  );
}

export { RouteFailure as ErrorBoundary } from "@/components/settings/route-failure";
