import { router } from "expo-router";

import { ConnectForm } from "@/components/entry/connect-form";
import { askToSwitch } from "@/components/entry/entry-links";
import { useConnectionControls } from "@/session/connection";
import { lossBetween } from "@/session/switch-server";
import { phone } from "@/upload/uploads";

export default function ChangeServer() {
  const { connection, connect } = useConnectionControls();

  return (
    <ConnectForm
      mayConnect={async (asked, next, link) => {
        if (connection === null) return true;

        const losing = await lossBetween(connection, next, link, phone.loss);

        return (
          losing === null ||
          askToSwitch(asked, { to: next.mediaUrl, from: connection.mediaUrl, link, losing })
        );
      }}
      onConnected={(next) => {
        if (next.mediaUrl === connection?.mediaUrl) router.back();
        else connect(next);
      }}
    />
  );
}
