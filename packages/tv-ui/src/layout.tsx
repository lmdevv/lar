/**
 * Screen bounds and whole-screen states shared by Lar Movies TV and Lar Music TV.
 */
import type { RenderErrorFallback } from "@lar-media/mobile-core/app-events-react";
import { useEffect } from "react";
import type { ReactNode } from "react";
import { StyleSheet, Text, View } from "react-native";

import { FocusButton } from "./controls";
import { CubeField, LoadingCube } from "./cube";
import type { CubeFieldProps } from "./cube";
import { useTvTheme } from "./theme";
import { TYPE } from "./type";

/** The side margin that keeps content inside a TV's visible picture, in Apple TV points. */
export const TV_MARGIN_X = 80;

/** The top and bottom margin that keeps content inside a TV's visible picture. */
export const TV_MARGIN_Y = 60;

/** Props for `TvScreen`. */
export interface TvScreenProps {
  readonly children: ReactNode;
  /** Draws the field of cubes behind screens that have no artwork. */
  readonly field?: CubeFieldProps["mood"] | undefined;
  /** Keeps children inside the TV's visible picture. */
  readonly padded?: boolean;
}

/** A full-screen ground. */
export function TvScreen({ children, field, padded = false }: TvScreenProps) {
  const theme = useTvTheme();

  return (
    <View style={[styles.screen, { backgroundColor: theme.bg }]}>
      {field === undefined ? null : <CubeField mood={field} />}
      <View style={[styles.screen, padded ? styles.padded : undefined]}>{children}</View>
    </View>
  );
}

/** Props for `TvLoading`. */
export interface TvLoadingProps {
  /** Read by VoiceOver; the screen shows only the cube. */
  readonly label: string;
}

/** Fills the space while its content loads. */
export function TvLoading({ label }: TvLoadingProps) {
  return (
    <View style={styles.centered}>
      <LoadingCube label={label} />
    </View>
  );
}

/** One action a `TvMessage` offers. */
export interface TvMessageAction {
  readonly label: string;
  readonly onPress: () => void;
}

const NO_ACTIONS: ReadonlyArray<TvMessageAction> = [];

/** Props for `TvMessage`. */
export interface TvMessageProps {
  readonly title: string;
  readonly description?: string | undefined;
  /** The first takes focus. */
  readonly actions?: ReadonlyArray<TvMessageAction> | undefined;
}

/** Fills the space when there is nothing to show, or when something failed. */
export function TvMessage({ title, description, actions = NO_ACTIONS }: TvMessageProps) {
  const theme = useTvTheme();

  return (
    <View style={styles.message}>
      <Text style={[TYPE.title, { color: theme.text }]}>{title}</Text>
      {description === undefined ? null : (
        <Text style={[TYPE.body, styles.description, { color: theme.textMuted }]}>
          {description}
        </Text>
      )}
      {actions.length === 0 ? null : (
        <View style={styles.actions}>
          {actions.map((action, index) => (
            <FocusButton
              key={action.label}
              label={action.label}
              preferredFocus={index === 0}
              onPress={action.onPress}
            />
          ))}
        </View>
      )}
    </View>
  );
}

/**
 * Builds the `ReportRenderErrors` fallback for a TV app: hides the splash screen on mount so a
 * render failure during launch is never trapped behind it, and shows a focusable "Try again"
 * button.
 */
export const tvRenderErrorFallback = (hideSplash: () => void): RenderErrorFallback =>
  function TvRenderErrorFallback({ retry }) {
    useEffect(() => {
      hideSplash();
    }, []);

    return (
      <TvScreen field="calm">
        <TvMessage
          title="Something went wrong"
          actions={[{ label: "Try again", onPress: () => void retry() }]}
        />
      </TvScreen>
    );
  };

const styles = StyleSheet.create({
  screen: {
    flex: 1,
  },
  padded: {
    paddingHorizontal: TV_MARGIN_X,
    paddingVertical: TV_MARGIN_Y,
  },
  centered: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  message: {
    flex: 1,
    justifyContent: "center",
    paddingHorizontal: TV_MARGIN_X,
  },
  description: {
    marginTop: 16,
    maxWidth: 960,
  },
  actions: {
    marginTop: 40,
    flexDirection: "row",
    gap: 8,
  },
});
