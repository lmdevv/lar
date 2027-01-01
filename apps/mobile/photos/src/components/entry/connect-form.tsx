import { describeConnectFailure, discoverServer } from "@lar-media/mobile-core/server";
import type { ServerConnection } from "@lar-media/mobile-core/server";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Failure } from "@/components/ui/failure";
import { Field } from "@/components/ui/field";
import { Screen } from "@/components/ui/screen";
import { parseEntryLink } from "@/lib/entry-link";
import type { EntryLink } from "@/lib/entry-link";
import type { Asked } from "@/lib/questions";
import { useQuestions } from "@/session/use-questions";

import { useHoldEntryLink } from "./entry-links";

export interface ConnectFormProps {
  /**
   * Whether to go on with the server found at the address, where the pasted link opens if it was one;
   * without it the form always does.
   */
  readonly mayConnect?: (
    asked: Asked,
    connection: ServerConnection,
    link: EntryLink | null,
  ) => Promise<boolean>;
  /** Runs with the server found at the address. */
  readonly onConnected: (connection: ServerConnection) => void;
}

/** The server's address, or a pasted invite or reset link, which opens once its server is found. */
export function ConnectForm({ mayConnect, onConnected }: ConnectFormProps) {
  const [address, setAddress] = useState("");
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const holdLink = useHoldEntryLink();
  const { confirm } = useQuestions();

  const submit = () =>
    confirm(async (asked) => {
      setPending(true);
      setFailure(null);

      const link = parseEntryLink(address);
      const result = await discoverServer(link?.server ?? address);

      const agreed = !result.ok || (await mayConnect?.(asked, result.connection, link)) !== false;

      setPending(false);

      if (!result.ok) return () => setFailure(describeConnectFailure(result.failure));

      if (!agreed) return null;

      return () => {
        if (link !== null) holdLink(link);
        onConnected(result.connection);
      };
    });

  return (
    <Screen hasFields>
      <Field
        label="Server address or invite link"
        placeholder="https://home.example"
        value={address}
        onChangeText={(text) => {
          setAddress(text);
          setFailure(null);
        }}
        keyboardType="url"
        textContentType="URL"
        autoCapitalize="none"
        returnKeyType="go"
        editable={!pending}
        onSubmitEditing={() => void submit()}
      />
      <Failure message={failure} />
      <Button
        label="Connect"
        pending={pending ? "Connecting…" : null}
        disabled={address.trim() === ""}
        onPress={() => void submit()}
      />
    </Screen>
  );
}
