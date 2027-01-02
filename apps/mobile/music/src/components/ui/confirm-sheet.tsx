import { router } from "expo-router";
import { View } from "react-native";

import { useAction } from "@/components/settings/use-action";

import { Button } from "./button";
import { SheetLayout } from "./sheet-layout";
import { Text } from "./text";

export interface ConfirmSheetProps {
  readonly title: string;
  readonly body: string;
  readonly confirmLabel: string;
  /** What the confirm button says while the action runs, such as `Removing…`. */
  readonly pendingLabel: string;
  /** What the button that backs out says, such as `Keep queue` (B10) or `Keep playlist` (C12). */
  readonly cancelLabel?: string;
  /** Destructive for removals; primary for consequential but safe steps (F22). */
  readonly tone?: "destructive" | "primary";
  /**
   * Runs the action, then moves on: dismiss the sheet, or go where the result lives. A rejection
   * keeps the sheet open with the server's message, so the person can retry or cancel.
   */
  readonly onConfirm: () => Promise<void>;
}

/** Asks before a consequential action, and runs it with pending and failure states. */
export function ConfirmSheet({
  title,
  body,
  confirmLabel,
  pendingLabel,
  cancelLabel = "Cancel",
  tone = "destructive",
  onConfirm,
}: ConfirmSheetProps) {
  const { pending, failure, run } = useAction();

  return (
    <SheetLayout
      title={title}
      subtitle={body}
      actions={
        <>
          <Button
            label={confirmLabel}
            pendingLabel={pendingLabel}
            pending={pending}
            variant={tone}
            onPress={() => run(onConfirm)}
          />
          <Button label={cancelLabel} variant="secondary" onPress={() => router.back()} />
        </>
      }
    >
      {failure === null ? null : (
        <View className="pb-2">
          <Text variant="calloutMedium" tone="danger" accessibilityLiveRegion="polite">
            {failure}
          </Text>
        </View>
      )}
    </SheetLayout>
  );
}
