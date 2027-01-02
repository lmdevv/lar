import { stateOf } from "@lar-media/photos-core/upload-words";
import { Stack } from "expo-router";
import { Check, CloudOff, Images, X } from "lucide-react-native";
import { Pressable, SectionList, View } from "react-native";

import { Button } from "@/components/ui/button";
import { CalmState } from "@/components/ui/calm-state";
import { Icon } from "@/components/ui/icon";
import { Screen } from "@/components/ui/screen";
import { Text } from "@/components/ui/text";
import type { Questions } from "@/lib/questions";
import { useQuestions } from "@/session/use-questions";

import { countsOf, failedFor, moreThan, percentOf, summaryOf } from "./progress";
import type { PhoneProgress, PhotoLeft } from "./progress";
import { askToStop, clearFailed, removePhoto, tryAgain } from "./uploads";
import { useUploads } from "./use-uploads";

/** One photo by its name, how far it is, and the way to take it out. */
function UploadRow({ id, name, share }: PhotoLeft) {
  const percent = share === undefined ? null : percentOf(share);

  return (
    <View className="min-h-12 flex-row items-center border-b border-hairline">
      <View
        accessible
        accessibilityLabel={percent === null ? name : `${name}, ${percent} percent`}
        className="min-w-0 flex-1 flex-row items-center gap-3 py-2"
      >
        <Text numberOfLines={1} ellipsizeMode="middle" className="min-w-0 flex-1">
          {name}
        </Text>
        {percent === null ? null : (
          <Text variant="label" tone="muted">
            {`${percent}%`}
          </Text>
        )}
      </View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Remove ${name}`}
        onPress={() => removePhoto(id)}
        className="-mr-3 size-11 items-center justify-center active:opacity-60"
      >
        <Icon icon={X} tone="muted" size="inline" />
      </Pressable>
    </View>
  );
}

/** How far the uploads are, and what stops them. */
function Going({ state, away }: { readonly state: string; readonly away: boolean }) {
  return (
    <View className="gap-1 pb-4">
      <View className="flex-row items-center gap-2">
        {away ? <Icon icon={CloudOff} tone="muted" /> : null}
        <Text variant="heading" accessibilityRole="header">
          {state}
        </Text>
      </View>
      <Text variant="label" tone="muted">
        Swiping Lar Photos out of the app switcher pauses this until you open it again.
      </Text>
    </View>
  );
}

/** What is left to upload, and what was not uploaded, by the reason. */
function Uploads({ progress }: { readonly progress: PhoneProgress }) {
  const { total, going, away, left, failed, failures, again } = progress;
  const reasons = failedFor(failures);
  const waiting = total - progress.uploaded - progress.had - progress.restored - failed;

  const sections = [
    ...reasons.map(({ why, photos }, nth) => ({
      key: why,
      title: why,
      data: photos,
      more: nth === reasons.length - 1 ? moreThan(failures.length, failed) : null,
    })),
    ...(left.length === 0
      ? []
      : [{ key: "left", title: null, data: left, more: moreThan(left.length, waiting) }]),
  ];

  if (sections.length === 0) {
    return (
      <Screen>
        {total === 0 ? (
          <CalmState icon={Images} title="Nothing to upload" />
        ) : (
          <CalmState icon={Check} title={summaryOf(progress)} />
        )}
      </Screen>
    );
  }

  return (
    <SectionList<PhotoLeft, (typeof sections)[number]>
      sections={sections}
      keyExtractor={({ id }) => id}
      contentInsetAdjustmentBehavior="automatic"
      stickySectionHeadersEnabled={false}
      className="flex-1 bg-bg"
      contentContainerClassName="w-full max-w-readable self-center px-5 pt-3 pb-10"
      ListHeaderComponent={
        <>
          {going ? <Going state={stateOf(countsOf(progress))} away={away} /> : null}
          {again > 0 ? <Button label="Try again" variant="secondary" onPress={tryAgain} /> : null}
        </>
      }
      renderSectionHeader={({ section: { title } }) =>
        title === null ? null : (
          <Text variant="bodyStrong" accessibilityRole="header" className="pt-5 pb-1">
            {title}
          </Text>
        )
      }
      renderItem={({ item }) => <UploadRow {...item} />}
      renderSectionFooter={({ section: { more } }) =>
        more === null ? null : (
          <Text variant="label" tone="muted" className="pt-3">
            {more}
          </Text>
        )
      }
    />
  );
}

/** The button in the bar: Stop while photos are on their way, and Clear once only failed ones are left. */
const actionFor = ({ going, failed }: PhoneProgress, questions: Questions) => {
  if (going) return { label: "Stop", onPress: () => void askToStop(questions) };

  return failed > 0 ? { label: "Clear", onPress: () => void clearFailed(questions) } : null;
};

/** The uploads, under a bar with the way to end them. */
export function UploadList() {
  const progress = useUploads();
  const action = actionFor(progress, useQuestions());

  return (
    <>
      <Stack.Screen
        options={{
          unstable_headerRightItems: () => (action === null ? [] : [{ type: "button", ...action }]),
        }}
      />
      <Uploads progress={progress} />
    </>
  );
}
