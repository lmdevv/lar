import { use, useLayoutEffect, useRef, useState } from "react";

import { agrees } from "@/lib/agrees";
import { openQuestions } from "@/lib/questions";
import type { Ground, Questions } from "@/lib/questions";

import { useConnectionControls } from "./connection";
import { SessionPhaseContext } from "./session-phase";

/**
 * The questions a screen asks before it does what can't be undone. What is agreed to is done only while
 * that screen is there, with the same server and person, and the same `about`, if it asks about more.
 */
export const useQuestions = (...about: ReadonlyArray<unknown>): Questions => {
  const { connection } = useConnectionControls();
  const phase = use(SessionPhaseContext);
  const person = phase !== null && "me" in phase ? phase.me.userId : null;
  const ground = useRef<Ground>(null);

  useLayoutEffect(() => {
    ground.current = [connection, person, ...about];

    return () => {
      ground.current = null;
    };
  });

  const [questions] = useState(() => openQuestions(() => ground.current, agrees));

  return questions;
};
