import { useEffect, useState } from "react";
import { AccessibilityInfo } from "react-native";

/** Whether the person asks iOS for less motion, also when they change that while the app is open. */
export const useLessMotion = (): boolean => {
  const [isLess, setIsLess] = useState(false);

  useEffect(() => {
    let isLeft = false;

    const read = async (): Promise<void> => {
      const now = await AccessibilityInfo.isReduceMotionEnabled();

      if (!isLeft) setIsLess(now);
    };

    void read();

    const watch = AccessibilityInfo.addEventListener("reduceMotionChanged", setIsLess);

    return () => {
      isLeft = true;
      watch.remove();
    };
  }, []);

  return isLess;
};
