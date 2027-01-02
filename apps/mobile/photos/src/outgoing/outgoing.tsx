import { Match } from "effect";
import * as Haptics from "expo-haptics";
import { Check, CircleAlert } from "lucide-react-native";
import {
  createContext,
  use,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { ReactNode } from "react";
import { AccessibilityInfo, Linking } from "react-native";

import { usePictures } from "@/library/pictures";
import { Notice } from "@/timeline/notice";

import { thisPhone } from "./phone";
import { makeSender } from "./sending";
import type { Sender, Sending } from "./sending";

const SenderContext = createContext<Sender | null>(null);

/**
 * Sends the person's photos out of the app for the screens under it, and ends that with their
 * session: nothing of a photo stays on the phone once they are signed out.
 */
export function OutgoingProvider({ children }: { readonly children: ReactNode }) {
  const pictures = usePictures();
  const latest = useRef(pictures);

  useLayoutEffect(() => {
    latest.current = pictures;
  }, [pictures]);

  const [sender] = useState(() =>
    makeSender(thisPhone(), {
      addressOf: (file) => latest.current.addressOf(file),
      whyFailed: (address, signal) => latest.current.whyFailed(address, signal),
      renewPass: () => latest.current.renewPass(),
    }),
  );

  useEffect(() => sender.end, [sender]);

  return (
    <SenderContext value={sender}>
      <Progress />
      {children}
    </SenderContext>
  );
}

/** What sends photos out of the app, and how the one on its way is doing. */
interface Outgoing {
  readonly sender: Sender;
  readonly sending: Sending;
}

/**
 * Follows what sends photos out of the app.
 *
 * @throws When used outside `OutgoingProvider`, a programming error.
 */
export const useOutgoing = (): Outgoing => {
  const sender = use(SenderContext);

  if (sender === null) throw new Error("useOutgoing must be used inside OutgoingProvider");

  return { sender, sending: useSyncExternalStore(sender.subscribe, sender.getSnapshot) };
};

/** How long a notice stays that asks for nothing, and one a person may want to answer. */
const SAID_MS = 2500;

const ASKED_MS = 10_000;

const FAILED = {
  files: { save: "The photo didn’t save", share: "The photo didn’t load" },
  phone: { save: "The photo didn’t save", share: "The share sheet didn’t open" },
  room: {
    save: "There’s not enough room on this device",
    share: "There’s not enough room on this device",
  },
} as const;

/** What the notice says; null for nothing. */
const wordsOf = Match.type<Sending>().pipe(
  Match.discriminatorsExhaustive("kind")({
    idle: () => null,
    asking: () => null,
    loading: ({ purpose, percent }) =>
      `${purpose === "save" ? "Saving" : "Getting ready"} ${percent}%`,
    handing: () => null,
    saved: () => "Saved to Photos",
    refused: () => "Lar Photos may not add photos",
    failed: ({ purpose, obstacle }) => FAILED[obstacle][purpose],
  }),
);

/** What a person can do about it; null for nothing. */
const actionOf = (sender: Sender) =>
  Match.type<Sending>().pipe(
    Match.discriminatorsExhaustive("kind")({
      idle: () => null,
      asking: () => null,
      loading: () => ({ label: "Cancel", onPress: sender.stop }),
      handing: () => null,
      saved: () => null,
      refused: () => ({ label: "Settings", onPress: () => void Linking.openSettings() }),
      failed: ({ purpose, parcel }) => ({
        label: "Try again",
        onPress: () => sender.send(purpose, parcel),
      }),
    }),
  );

const ICONS = { saved: Check, refused: CircleAlert, failed: CircleAlert } as const;

/**
 * Says each step to VoiceOver, and ends how it went after a while. It is there once, whichever
 * screen draws the notice.
 */
function Progress() {
  const { sender, sending } = useOutgoing();
  const { kind } = sending;

  const begin = useEffectEvent(() => {
    const words = wordsOf(sending);

    if (kind === "saved") void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);

    if (words !== null) AccessibilityInfo.announceForAccessibility(words);
  });

  useEffect(() => {
    begin();

    if (kind !== "saved" && kind !== "refused" && kind !== "failed") return undefined;

    const timer = setTimeout(sender.stop, kind === "saved" ? SAID_MS : ASKED_MS);

    return () => clearTimeout(timer);
  }, [kind, sender]);

  return null;
}

/** Whether there is something to say of the photo on its way out. */
export const isSaid = (sending: Sending): boolean => wordsOf(sending) !== null;

/** Shows how the photo on its way out is doing, over whatever screen is open. */
export function OutgoingNotice({ bottom }: { readonly bottom: number }) {
  const { sender, sending } = useOutgoing();
  const { kind } = sending;
  const words = wordsOf(sending);

  if (words === null) return null;

  const action = actionOf(sender)(sending);
  const icon = kind === "saved" || kind === "refused" || kind === "failed" ? ICONS[kind] : null;

  return <Notice text={words} bottom={bottom} icon={icon} action={action} />;
}
