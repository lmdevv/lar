import { ImageOff } from "lucide-react-native";
import { View } from "react-native";

import { Icon } from "@/components/ui/icon";
import { Text } from "@/components/ui/text";

/** What is said of a photo that is gone. */
export const GONE = "This photo is gone";

/** Says so where the photo was: over its page, which these words leave with. */
export function GonePage({ left, width }: { readonly left: number; readonly width: number }) {
  return (
    <View
      pointerEvents="none"
      className="absolute inset-y-0 items-center justify-center gap-3 px-8"
      style={{ left, width }}
    >
      <Icon icon={ImageOff} tone="muted" size="state" />
      <Text variant="heading" className="text-center">
        {GONE}
      </Text>
    </View>
  );
}
