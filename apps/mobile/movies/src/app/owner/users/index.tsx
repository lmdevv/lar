import { ROLE_LABELS, expiryLine } from "@lar-media/mobile-core/accounts";
import type { PendingInvite } from "@lar-media/mobile-core/accounts";
import { describeFailure } from "@lar-media/mobile-core/failure";
import {
  useHousehold,
  usePendingInvites,
  useRevokeInvite,
} from "@lar-media/mobile-core/use-accounts";
import { router } from "expo-router";
import { Link, Plus, User } from "lucide-react-native";
import { Alert } from "react-native";

import {
  OwnerScreen,
  PagedView,
  SectionHeading,
  showActions,
  useNow,
} from "@/components/owner/parts";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { ListRow } from "@/components/ui/list-row";

const invite = () => router.push("/owner/users/invite");

const MINUTE_MS = 60_000;

const DAY_MS = 1440 * MINUTE_MS;

/** How long a pending invite has left: days for a join invite, minutes for a sign-in invite. */
const leftLine = (pending: PendingInvite, now: number): string => {
  if (pending.expiresAt <= now) return "Expired";

  if (pending.kind === "join") {
    return expiryLine(Math.max(1, Math.ceil((pending.expiresAt - now) / DAY_MS)));
  }

  const minutes = Math.max(1, Math.ceil((pending.expiresAt - now) / MINUTE_MS));

  return minutes === 1 ? "Expires in 1 minute" : `Expires in ${minutes} minutes`;
};

function PendingInviteRow({ invite: pending }: { readonly invite: PendingInvite }) {
  const revoke = useRevokeInvite();
  const now = useNow(60_000);

  const label =
    pending.kind === "join"
      ? `${ROLE_LABELS[pending.role]} Invite`
      : `Sign-In for ${pending.username}`;

  return (
    <ListRow
      icon={Link}
      title={label}
      detail={leftLine(pending, now)}
      onPress={() =>
        showActions(label, [
          {
            label: "Revoke Invite",
            destructive: true,
            onPress: () => {
              revoke(pending).catch((cause: unknown) => {
                Alert.alert("Couldn’t Revoke Invite", describeFailure(cause));
              });
            },
          },
        ])
      }
    />
  );
}

export default function UsersAndInvites() {
  const users = useHousehold();
  const invites = usePendingInvites();

  return (
    <OwnerScreen
      title="Users & Invites"
      trailing={<IconButton icon={Plus} label="Invite Someone" onPress={invite} />}
    >
      <PagedView list={users}>
        {(rows) =>
          rows.map((user) => (
            <ListRow
              key={user.userId}
              icon={User}
              title={user.displayName ?? user.username}
              {...(user.displayName === null ? {} : { subtitle: user.username })}
              detail={
                user.status === "suspended"
                  ? `${ROLE_LABELS[user.role]} · Suspended`
                  : ROLE_LABELS[user.role]
              }
              onPress={() =>
                router.push({ pathname: "/owner/users/[userId]", params: { userId: user.userId } })
              }
            />
          ))
        }
      </PagedView>
      {invites.status === "ready" && invites.rows.length === 0 ? null : (
        <>
          <SectionHeading>Pending Invites</SectionHeading>
          <PagedView list={invites}>
            {(rows) => rows.map((each) => <PendingInviteRow key={each.inviteId} invite={each} />)}
          </PagedView>
        </>
      )}
      <Button label="Invite Someone" icon={Plus} onPress={invite} />
    </OwnerScreen>
  );
}
