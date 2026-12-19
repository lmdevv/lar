import { SLEEP_MAX_HOURS, SLEEP_PRESET_MINUTES } from "@lar-media/contracts/sleep-timer";
import { describeFailure } from "@lar-media/mobile-core/failure";
import { useSleepTimer } from "@lar-media/player/sleep";
import { Moon } from "lucide-react-native";
import { ActionSheetIOS, Alert } from "react-native";

import { IconButton } from "@/components/ui/icon-button";
import { Row, RowChevron } from "@/components/ui/row";

const failed = (error: Error) => Alert.alert("Sleep timer", describeFailure(error));

function useSleepMenu(mode: "song" | "radio") {
  const { label, set, cancel } = useSleepTimer();

  const custom = () =>
    Alert.prompt(
      "Sleep timer",
      `Minutes (1–${String(SLEEP_MAX_HOURS * 60 + 59)})`,
      (text) => {
        void set(Number(text)).catch(failed);
      },
      "plain-text",
      "",
      "number-pad",
    );

  const show = () => {
    const actions = [
      ...SLEEP_PRESET_MINUTES.map((minutes) => ({
        title: `${String(minutes)} minutes`,
        run: () => set(minutes).catch(failed),
      })),
      { title: "Custom minutes…", run: custom },
      ...(mode === "radio"
        ? []
        : [
            { title: "End of song", run: () => set("song").catch(failed) },
            { title: "End of album", run: () => set("album").catch(failed) },
          ]),
      ...(label === null ? [] : [{ title: "Cancel timer", run: () => cancel().catch(failed) }]),
    ];

    ActionSheetIOS.showActionSheetWithOptions(
      {
        title: label === null ? "Sleep timer" : `Sleep timer · ${label}`,
        options: [...actions.map((action) => action.title), "Close"],
        cancelButtonIndex: actions.length,
      },
      (index) => {
        actions[index]?.run();
      },
    );
  };

  return { label, show };
}

/** The timer in the playing song’s More sheet, including the remaining time when active. */
export function SleepTimerRow() {
  const { label, show } = useSleepMenu("song");

  return (
    <Row
      title="Sleep timer"
      leading={{ kind: "icon", icon: Moon, tone: label === null ? "default" : "accent" }}
      detail={{ text: label ?? "Off", variant: "callout" }}
      trailing={<RowChevron />}
      onPress={show}
    />
  );
}

/** Show the active timer and let the listener replace or cancel it from Now Playing. */
export function SleepTimerButton({ live = false }: { readonly live?: boolean }) {
  const { label, show } = useSleepMenu(live ? "radio" : "song");

  return (
    <IconButton
      icon={Moon}
      label={label === null ? "Sleep timer" : `Sleep timer, ${label}`}
      tone={live ? "overArt" : label === null ? "default" : "accent"}
      filled={label !== null}
      onPress={show}
    />
  );
}
