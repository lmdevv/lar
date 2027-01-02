import { requireNativeView } from "expo";
import type { ViewProps } from "react-native";

/** The keys the viewer hears (`KeyPressesModule.swift`). */
export type Key = "left" | "right" | "escape" | "space";

interface KeyPressesProps extends ViewProps {
  readonly keys: ReadonlyArray<Key>;
  readonly isActive: boolean;
  readonly onKey: (event: { readonly nativeEvent: { readonly key: Key } }) => void;
}

const NativeKeyPresses = requireNativeView<KeyPressesProps>("KeyPresses");

/** Hears some keys of a connected keyboard while `isActive`. It draws nothing and takes no touches. */
export function KeyPresses({
  keys,
  isActive,
  onKey,
}: {
  readonly keys: ReadonlyArray<Key>;
  readonly isActive: boolean;
  readonly onKey: (key: Key) => void;
}) {
  return (
    <NativeKeyPresses
      keys={keys}
      isActive={isActive}
      onKey={({ nativeEvent }) => onKey(nativeEvent.key)}
      pointerEvents="none"
      accessibilityElementsHidden
      className="absolute h-px w-px"
    />
  );
}
