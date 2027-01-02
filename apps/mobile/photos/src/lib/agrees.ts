import { Alert } from "react-native";

import type { Question } from "./questions";

/**
 * Asks the person in iOS's own alert; whether they chose the action. An alert outlives the screen that
 * asked, so the app asks through `useQuestions`, which knows whether the answer still counts.
 */
export const agrees = ({
  title,
  message,
  action,
  cancel = "Cancel",
  style = "default",
}: Question): Promise<boolean> =>
  new Promise((resolve) => {
    Alert.alert(
      title,
      message,
      [
        { text: cancel, style: "cancel", onPress: () => resolve(false) },
        { text: action, style, onPress: () => resolve(true) },
      ],
      { cancelable: true, onDismiss: () => resolve(false) },
    );
  });
