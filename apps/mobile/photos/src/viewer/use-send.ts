import { useEffect, useEffectEvent, useState } from "react";

import { useOutgoing } from "@/outgoing/outgoing";
import { isFree } from "@/outgoing/sending";
import type { Purpose } from "@/outgoing/sending";

import { answerTo } from "./target";
import type { Asked, Target } from "./target";

/** What saves and shares the open photo. */
interface SendOpen {
  /** Whether there is a file to send, as far as is known, and nothing else is on its way out. */
  readonly canSend: boolean;
  /** Sends the photo, once the server has said which files it has. */
  readonly send: (purpose: Purpose) => void;
}

/**
 * Sends the open photo out of the app, and ends what is for a photo the person left.
 *
 * @param target - What the actions are for; null once the viewer closes.
 * @param gone - The photo that is gone, as the server last said; null for none.
 * @param isMoving - Whether the photo may yet make room for another one, as under a finger.
 */
export const useSend = (
  target: Target | null,
  gone: string | null,
  isMoving: boolean,
): SendOpen => {
  const { sender, sending } = useOutgoing();
  const [asked, setAsked] = useState<Asked | null>(null);
  const photo = target?.photo ?? null;

  const go = useEffectEvent(() => {
    if (asked === null) return;

    const answer = answerTo(asked, target);

    if (answer === "later") return;

    if (answer !== "never") sender.send(asked.purpose, answer);

    setAsked(null);
  });

  const isPacked = target !== null && target.parcel !== null;
  const maySend = target !== null && target.maySend;

  // The sender shares only what it knows to be seen, so it hears that first.
  useEffect(() => sender.see(photo, isMoving), [sender, photo, isMoving]);
  useEffect(() => go(), [asked, isPacked, photo, maySend]);
  useEffect(() => () => sender.see(null, false), [sender]);

  useEffect(() => {
    if (gone !== null) sender.lose(gone);
  }, [sender, gone]);

  return {
    canSend: maySend && isFree(sending),
    send: (purpose) => {
      if (photo !== null) setAsked({ photo, purpose });
    },
  };
};
