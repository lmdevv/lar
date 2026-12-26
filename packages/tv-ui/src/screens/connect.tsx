/**
 * The first screen of a Lar TV app: which server to use.
 */
import { describeConnectFailure, discoverServer } from "@lar-media/mobile-core/server";
import type { ServerConnection } from "@lar-media/mobile-core/server";
import { useRef, useState } from "react";
import { StyleSheet, Text, View } from "react-native";

import { FocusButton } from "../controls";
import { ProductCube } from "../cube";
import { TvTextField } from "../field";
import { TvScreen } from "../layout";
import { useTvTheme } from "../theme";
import { TYPE } from "../type";

/** Props for `TvConnectScreen`. */
export interface TvConnectScreenProps {
  readonly appName: string;
  readonly initialAddress?: string;
  readonly onConnected: (connection: ServerConnection) => void;
}

/** Asks for a Lar server's address, finds its endpoints, and calls `onConnected`. */
export function TvConnectScreen({
  appName,
  initialAddress = "",
  onConnected,
}: TvConnectScreenProps) {
  const theme = useTvTheme();
  const [address, setAddress] = useState(initialAddress);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /** Counts edits, so the answer for an address since changed is dropped. */
  const edits = useRef(0);
  const trimmed = address.trim();

  const changeAddress = (next: string) => {
    edits.current += 1;
    setAddress(next);
    setBusy(false);
    setError(null);
  };

  const submit = async () => {
    if (trimmed === "" || busy) return;

    setBusy(true);
    setError(null);

    const asked = edits.current;
    const result = await discoverServer(trimmed);

    if (edits.current !== asked) return;

    setBusy(false);

    if (!result.ok) {
      setError(describeConnectFailure(result.failure));

      return;
    }

    onConnected(result.connection);
  };

  return (
    <TvScreen field="lit" padded>
      <View style={styles.column}>
        <ProductCube size={132} />
        <Text style={[TYPE.hero, styles.title, { color: theme.text }]}>{appName}</Text>
        <TvTextField
          kind="address"
          placeholder="Server address"
          preferredFocus
          value={address}
          onChange={changeAddress}
          onSubmit={() => {
            void submit();
          }}
        />
        <View style={styles.below}>
          {error === null ? null : (
            <Text style={[TYPE.body, { color: theme.danger }]}>{error}</Text>
          )}
          <View style={styles.action}>
            <FocusButton
              label={busy ? "Connecting…" : "Connect"}
              rank="primary"
              disabled={busy || trimmed === ""}
              onPress={() => {
                void submit();
              }}
            />
          </View>
        </View>
      </View>
    </TvScreen>
  );
}

const styles = StyleSheet.create({
  column: {
    flex: 1,
    justifyContent: "center",
    width: 900,
  },
  title: {
    marginTop: 32,
    marginBottom: 40,
  },
  below: {
    height: 160,
    paddingTop: 32,
    gap: 20,
  },
  action: {
    flexDirection: "row",
  },
});
