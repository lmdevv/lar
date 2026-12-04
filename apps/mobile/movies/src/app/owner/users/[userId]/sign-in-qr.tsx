import { useHousehold } from "@lar-media/mobile-core/use-accounts";
import { useLocalSearchParams } from "expo-router";

import { OwnerScreen, PagedView } from "@/components/owner/parts";
import { SignInQr } from "@/components/sign-in-qr";

/** A person's sign-in QR code, which signs a phone in as them once within 15 minutes. */
export default function PersonSignInQr() {
  const params = useLocalSearchParams<{ userId: string }>();
  const users = useHousehold();

  const user =
    users.status === "ready" ? users.rows.find((each) => each.userId === params.userId) : undefined;

  return (
    <OwnerScreen title={user?.username ?? "Person"} fallback="/owner/users">
      {user === undefined ? (
        <PagedView list={users}>{() => null}</PagedView>
      ) : (
        <SignInQr
          userId={user.userId}
          username={user.username}
          forbidden={`You can’t sign in ${user.username}.`}
        />
      )}
    </OwnerScreen>
  );
}
