/**
 * The person signed in on this TV beside what they can change.
 */
import type { ReactNode } from "react";
import { Alert, StyleSheet, Text, TVFocusGuideView, View } from "react-native";

import { FocusRow } from "../controls";
import { PersonCube } from "../cube";
import { TvScreen } from "../layout";
import { useTvTheme } from "../theme";
import { TYPE } from "../type";

const CUBE_SIZE = 260;

/** Props for `TvSettingsScreen`. */
export interface TvSettingsScreenProps {
  readonly username: string;
  /** `FocusRow`s, with leaving last. */
  readonly children: ReactNode;
}

/** Lays an app's settings rows beside the person's cube. */
export function TvSettingsScreen({ username, children }: TvSettingsScreenProps) {
  const theme = useTvTheme();

  return (
    <TvScreen field="calm" padded>
      <View style={styles.columns}>
        <View style={styles.person}>
          <PersonCube name={username} size={CUBE_SIZE} />
          <Text style={[TYPE.title, styles.name, { color: theme.text }]} numberOfLines={1}>
            {username}
          </Text>
        </View>
        <TVFocusGuideView autoFocus style={styles.rows}>
          {children}
        </TVFocusGuideView>
      </View>
    </TvScreen>
  );
}

/** Props for `ChangeServerRow`. */
export interface ChangeServerRowProps {
  /** The server in use, as people type it. */
  readonly host: string;
  readonly preferredFocus?: boolean | undefined;
  readonly onChangeServer: () => void;
}

/** Leaves the server after asking, since coming back takes its address and a new sign-in. */
export function ChangeServerRow({ host, preferredFocus, onChangeServer }: ChangeServerRowProps) {
  return (
    <FocusRow
      title="Change server"
      detail={host}
      leadingIcon="server"
      preferredFocus={preferredFocus}
      onPress={() =>
        Alert.alert("Change server?", `You will be signed out of ${host}.`, [
          { text: "Cancel", style: "cancel" },
          { text: "Change server", style: "destructive", onPress: onChangeServer },
        ])
      }
    />
  );
}

const styles = StyleSheet.create({
  columns: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
  },
  person: {
    width: 600,
  },
  name: {
    marginTop: 32,
  },
  rows: {
    width: 920,
  },
});
