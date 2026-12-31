import { useEffect, useState } from "react";
import { ActivityIndicator, View } from "react-native";

/** How long a screen waits before it says so: an answer that comes sooner shows no spinner. */
const SHOWN_AFTER_MS = 400;

/** Says that a screen waits for what it shows, where that will be, once the wait is felt. */
export function Loading() {
  const [shown, setShown] = useState(false);

  useEffect(() => {
    const timer = setTimeout(() => setShown(true), SHOWN_AFTER_MS);

    return () => clearTimeout(timer);
  }, []);

  if (!shown) return null;

  return (
    <View className="items-center pt-20">
      <ActivityIndicator
        size="large"
        colorClassName="accent-text-muted"
        accessibilityLabel="Loading"
      />
    </View>
  );
}
