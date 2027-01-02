import { staysText } from "@lar-media/photos-core/days-left";
import { photoFacts } from "@lar-media/photos-core/details";
import type { Fact, OwnDetail, PhotoDetail } from "@lar-media/photos-core/details";
import { useLocalSearchParams, useRouter } from "expo-router";
import {
  Aperture,
  Calendar,
  CloudOff,
  Folder,
  Image,
  ImageOff,
  Lock,
  MapPin,
  Trash2,
  User,
  Video,
} from "lucide-react-native";
import type { LucideIcon } from "lucide-react-native";
import { ScrollView, View } from "react-native";

import { Icon } from "@/components/ui/icon";
import { Loading } from "@/components/ui/loading";
import { Text } from "@/components/ui/text";
import { useDaysLeft } from "@/library/days-left";
import { KeyPresses } from "@/viewer/key-presses";
import type { Key } from "@/viewer/key-presses";
import { useShown } from "@/viewer/use-shown";
import { useOffline } from "@/session/use-offline";

const ICONS = {
  Taken: Calendar,
  Clip: Video,
  Camera: Aperture,
  Place: MapPin,
  "Added by": User,
} as const;

/** What a fact is drawn with; what the file is says it for the photo itself. */
const iconOf = (name: Fact["name"], detail: PhotoDetail): LucideIcon => {
  if (name === "File" || name === "Size") return detail.kind === "video" ? Video : Image;

  if (name === "Kept in") {
    return detail.seenIn === "place" && detail.place.kind === "vault" ? Lock : Folder;
  }

  return ICONS[name];
};

/** One thing to tell, read by VoiceOver as one: its name, then its lines. */
function FactRow({
  icon,
  name,
  lines,
}: {
  readonly icon: LucideIcon;
  readonly name: string;
  readonly lines: ReadonlyArray<string>;
}) {
  const [first, ...rest] = lines;

  return (
    <View
      accessible
      accessibilityLabel={`${name}: ${lines.join(", ")}`}
      className="min-h-11 flex-row gap-3"
    >
      <View className="pt-0.5">
        <Icon icon={icon} tone="muted" size="inline" />
      </View>
      <View className="min-w-0 flex-1">
        <Text>{first}</Text>
        {rest.map((line) => (
          <Text key={line} variant="label" tone="muted">
            {line}
          </Text>
        ))}
      </View>
    </View>
  );
}

/** How long a photo of the trash still stays; nothing for any other. */
function Stays({ goesAt }: Pick<OwnDetail, "goesAt">) {
  const left = useDaysLeft(goesAt);

  return left === null ? null : (
    <FactRow icon={Trash2} name="In the trash" lines={[staysText(left)]} />
  );
}

const KEYS: ReadonlyArray<Key> = ["escape"];

const NOTHING_BESIDE: ReadonlyArray<string> = [];

/** What is known of the open photo, in a sheet over it. */
export default function PhotoDetails() {
  const { photo } = useLocalSearchParams<{ photo: string }>();
  const { detail, isGone } = useShown(photo, NOTHING_BESIDE);
  const isOffline = useOffline();
  const router = useRouter();

  const pressKey = (key: Key): void => {
    if (key === "escape") router.back();
  };

  return (
    <ScrollView contentInsetAdjustmentBehavior="automatic" className="flex-1">
      <View className="w-full max-w-readable gap-5 self-center px-5 pt-8 pb-10">
        <KeyPresses keys={KEYS} isActive onKey={pressKey} />
        <Text variant="heading" accessibilityRole="header">
          Details
        </Text>
        {detail !== null ? (
          <>
            {photoFacts(detail).map(({ name, lines }) => (
              <FactRow key={name} icon={iconOf(name, detail)} name={name} lines={lines} />
            ))}
            {detail.seenIn === "place" ? <Stays goesAt={detail.goesAt} /> : null}
          </>
        ) : isGone || isOffline ? (
          <View className="flex-row items-center gap-4">
            <Icon icon={isGone ? ImageOff : CloudOff} tone="muted" size="inline" />
            <Text tone="muted">{isGone ? "This photo is gone" : "Reconnecting"}</Text>
          </View>
        ) : (
          <Loading />
        )}
      </View>
    </ScrollView>
  );
}
