import { ROLE_LABELS } from "@lar-media/mobile-core/accounts";
import { describeFailure } from "@lar-media/mobile-core/failure";
import { displayHost } from "@lar-media/mobile-core/server";
import { useFollowedRelease } from "@lar-media/mobile-core/server-release";
import { usePlatform } from "@lar-media/sdk/react";
import { Option } from "effect";
import Constants from "expo-constants";
import { router } from "expo-router";
import { LogOut, MonitorSmartphone, Pencil, QrCode, ScanLine, Server } from "lucide-react-native";
import { Alert, View } from "react-native";

import { AppearancePicker } from "@/components/ui/appearance-picker";
import { Avatar } from "@/components/ui/avatar";
import { Failure } from "@/components/ui/failure";
import { Row } from "@/components/ui/row";
import { Screen } from "@/components/ui/screen";
import { Text } from "@/components/ui/text";
import { can, nameOf } from "@/lib/me";
import { useAction } from "@/lib/use-action";
import { useConnection } from "@/session/connection";
import { useMe } from "@/session/session-phase";
import { useSignOut } from "@/session/use-sign-out";
import { useQuestions } from "@/session/use-questions";
import { agreesToLeave } from "@/upload/uploads";

/** The server's address, with the release it runs and, when the two disagree, what to update. */
function ServerRow() {
  const { mediaUrl } = useConnection();
  const { server, advice } = useFollowedRelease();
  const release = Option.match(server, { onNone: () => [], onSome: (its) => [`Lar ${its}`] });
  const detail = [...release, ...(advice === null ? [] : [advice.title])].join(" · ");

  return <Row icon={Server} title={displayHost(mediaUrl)} {...(detail === "" ? {} : { detail })} />;
}

/** The person's own screen: who they are, their devices and server, the theme, and signing out. */
export default function YourAccount() {
  const me = useMe();
  const platform = usePlatform();
  const signOut = useSignOut();
  const leave = useAction();
  const { confirm } = useQuestions();

  const askToSignOut = () =>
    confirm(async (asked) =>
      (await agreesToLeave(asked, "Sign out?", "Sign out")) ? () => leave.run(signOut) : null,
    );

  const name = nameOf(me);
  const role = ROLE_LABELS[me.role];
  // The username is what they sign in with, so it shows when the name is another.
  const detail = name === me.username ? role : `${role} · ${me.username}`;
  const version = Constants.expoConfig?.version;

  const rename = () => {
    Alert.prompt(
      "Your name",
      undefined,
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Save",
          onPress: (typed?: string) => {
            const displayName = typed?.trim() ?? "";

            if (displayName === "" || displayName === me.displayName) return;

            platform.core.accounts.me.setDisplayName({ displayName }).catch((cause: unknown) => {
              Alert.alert("Couldn’t change your name", describeFailure(cause));
            });
          },
        },
      ],
      "plain-text",
      name,
    );
  };

  return (
    <Screen>
      <View
        accessible
        accessibilityLabel={`${name}, ${detail}`}
        className="items-center gap-3 pb-2"
      >
        <Avatar name={name} />
        <View className="items-center">
          <Text variant="heading" className="text-center">
            {name}
          </Text>
          <Text variant="label" tone="muted" className="text-center">
            {detail}
          </Text>
        </View>
      </View>
      <AppearancePicker />
      <View>
        <ServerRow />
        {can(me, "devices") ? (
          <>
            <Row icon={Pencil} title="Change name" onPress={rename} />
            <Row
              icon={MonitorSmartphone}
              title="Devices"
              opens
              onPress={() => router.push("/devices")}
            />
            <Row
              icon={QrCode}
              title="Add a device"
              opens
              onPress={() => router.push("/add-device")}
            />
            <Row
              icon={ScanLine}
              title="Approve a device"
              opens
              onPress={() => router.push("/approve-device")}
            />
          </>
        ) : null}
        <Row
          icon={LogOut}
          title={leave.pending ? "Signing out…" : "Sign out"}
          tone="danger"
          onPress={() => void askToSignOut()}
        />
      </View>
      <Failure message={leave.failure} />
      {version === undefined ? null : (
        <Text variant="label" tone="muted" className="text-center">
          {`Lar Photos ${version}`}
        </Text>
      )}
    </Screen>
  );
}
