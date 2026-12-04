import type { DownloadTarget } from "@/downloads/sync/models";
import { describeFailure } from "@lar-media/mobile-core/failure";
import * as Haptics from "expo-haptics";
import { CircleArrowDown, CircleCheck, CircleMinus, RotateCw } from "lucide-react-native";

import { useDownload } from "@/downloads";
import { downloadRows } from "@/lib/download-row";
import type { DownloadPress } from "@/lib/row-actions";
import { DEVICE_FAMILY } from "@/lib/this-device";

import { Row } from "../ui/row";
import type { TextTone } from "../ui/text";

const ICONS = {
  download: CircleArrowDown,
  retry: RotateCw,
  remove: CircleMinus,
  downloaded: CircleCheck,
} as const;

/** Why a download press failed, in the words its sheet shows. */
const downloadFailure = (cause: unknown): string =>
  cause instanceof Error ? describeFailure(cause) : "Couldn’t download it. Try again.";

/**
 * The download rows of `target` with what pressing each does, for its sheet and its row's menu:
 * retry, or download or remove it, then a success haptic. A press rejects with the failure.
 */
export const useDownloadPresses = (target: DownloadTarget): ReadonlyArray<DownloadPress> => {
  const download = useDownload(target);

  const labels = downloadRows(
    download.status,
    download.canToggle,
    download.freedBytes,
    DEVICE_FAMILY,
  );

  return labels.map((label) => ({
    label,
    press:
      label.action === "none"
        ? null
        : async () => {
            if (label.action === "retry") download.retry();
            else await download.toggle();

            void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
          },
  }));
};

/**
 * A sheet's download rows, from `useDownloadPresses`; `onDone` closes the sheet, `onFailure` shows
 * why adding failed.
 */
export function DownloadRow({
  presses,
  tone,
  onDone,
  onFailure,
}: {
  readonly presses: ReadonlyArray<DownloadPress>;
  /** The sheet's icon tone: C08's icons are muted, A11's are not. */
  readonly tone: TextTone;
  readonly onDone: () => void;
  readonly onFailure: (message: string) => void;
}) {
  const run = async (press: () => Promise<void>) => {
    try {
      await press();
      onDone();
    } catch (cause) {
      onFailure(downloadFailure(cause));
    }
  };

  return presses.map(({ label, press }) => {
    const leading = { kind: "icon", icon: ICONS[label.icon], tone } as const;
    const onPress = press === null ? undefined : () => void run(press);

    return label.subtitle === null ? (
      <Row key={label.action} title={label.title} leading={leading} onPress={onPress} />
    ) : (
      <Row
        key={label.action}
        title={label.title}
        subtitle={label.subtitle}
        leading={leading}
        onPress={onPress}
      />
    );
  });
}
