import { router, usePathname } from "expo-router";
import { ArrowUp, Check, CloudOff, TriangleAlert } from "lucide-react-native";
import { use, useEffect } from "react";
import { AccessibilityInfo, AppState, Pressable } from "react-native";

import { Icon } from "@/components/ui/icon";
import { ProgressRing } from "@/components/ui/progress-ring";
import { Text } from "@/components/ui/text";
import { IsPhotoOpenContext, usePauseTopTaps } from "@/viewer/open-photo";

import { endingOf, signLabelOf, spokenOf } from "./progress";
import { showsSign } from "./sign-screens";
import { clearDone } from "./uploads";
import { useUploads } from "./use-uploads";

const LIST = "/photo-uploads";

/** How long the check stays once all is through. */
const SEEN_AFTER_MS = 5000;

/** The bar's small sign of photos on their way, which opens the list of what is left. */
export function UploadSign() {
  const progress = useUploads();
  const pauseTopTaps = usePauseTopTaps();
  const { going, away, failed, share } = progress;
  const ending = going || failed > 0 ? null : endingOf(progress);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={signLabelOf(progress)}
      accessibilityHint="Shows what is left"
      onPressIn={pauseTopTaps}
      onPress={() => {
        pauseTopTaps();
        router.push(LIST);
      }}
      className="min-h-11 min-w-11 flex-row items-center justify-center gap-1.5 px-2 active:opacity-60"
    >
      {going ? (
        <ProgressRing share={share}>
          <Icon icon={away ? CloudOff : ArrowUp} size="small" />
        </ProgressRing>
      ) : failed > 0 ? (
        <Icon icon={TriangleAlert} tone="danger" />
      ) : (
        <Icon icon={Check} tone="accent" />
      )}
      {ending === null ? null : (
        // Like all in iOS's bars it does not grow: what has no room there goes into a menu, the + with it.
        <Text variant="label" numberOfLines={1} maxFontSizeMultiplier={1}>
          {ending}
        </Text>
      )}
    </Pressable>
  );
}

/** Has VoiceOver say that uploads began, wait, or ended, wherever the person is in the app. */
const useSpoken = (words: string): void => {
  useEffect(() => {
    if (words !== "") AccessibilityInfo.announceForAccessibility(words);
  }, [words]);
};

/** Takes the sign away once it has shown for a while that all is through. */
const useClearedOnceSeen = (isThrough: boolean): void => {
  useEffect(() => {
    if (!isThrough) return undefined;

    let timer: ReturnType<typeof setTimeout> | undefined;

    const count = (state: string | null | undefined): void => {
      clearTimeout(timer);

      if (state === "active") timer = setTimeout(clearDone, SEEN_AFTER_MS);
    };

    count(AppState.currentState);
    const following = AppState.addEventListener("change", count);

    return () => {
      clearTimeout(timer);
      following.remove();
    };
  }, [isThrough]);
};

/** What the uploads do on every screen of the app. It draws nothing. */
export function UploadsFollowed() {
  const progress = useUploads();
  const { total, going, failed } = progress;
  const isSignShown = showsSign(usePathname(), use(IsPhotoOpenContext));

  useSpoken(spokenOf(progress));
  useClearedOnceSeen(total > 0 && !going && failed === 0 && isSignShown);

  return null;
}
