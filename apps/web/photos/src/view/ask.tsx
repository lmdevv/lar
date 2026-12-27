import { createContext, use, useState } from "react";
import type { ReactNode } from "react";

import { useLastSession } from "@/session/session";

import { onDemand } from "./on-demand";

const Question = onDemand(async () => (await import("./question")).Question);

/** Something to ask the person before it is done. */
interface Asked {
  readonly title: string;
  /** What happens, in a sentence or two that say it on any screen. */
  readonly words: string;
  /** The word on the button that does it. */
  readonly action: string;
  readonly onConfirm: () => void;
}

const AskContext = createContext<((asked: Asked) => void) | null>(null);

/**
 * Asks a question that comes only once the server has said something, by when the person may have
 * closed the dialog or left the screen it is about. It opens over whatever is there.
 */
export const useAsk = (): ((asked: Asked) => void) => {
  const ask = use(AskContext);

  if (ask === null) throw new Error("useAsk needs a QuestionsProvider");

  return ask;
};

/** The questions of one session, in the order they came. */
interface Questions {
  readonly sessionId: string | null;
  readonly asked: ReadonlyArray<Asked>;
  /** How many of them the person has answered. */
  readonly answered: number;
}

/**
 * Keeps the questions of all the screens under it and opens them one after another, each until it is
 * answered. Those of a session that is over are dropped with it.
 */
export function QuestionsProvider({ children }: { readonly children: ReactNode }) {
  const sessionId = useLastSession()?.sessionId ?? null;

  const [questions, setQuestions] = useState<Questions>({ sessionId, asked: [], answered: 0 });

  if (questions.sessionId !== sessionId) setQuestions({ sessionId, asked: [], answered: 0 });

  // A value of its own for as long as the page is open, as every screen that asks reads it.
  const [ask] = useState(
    () =>
      (one: Asked): void =>
        setQuestions((now) => ({ ...now, asked: [...now.asked, one] })),
  );

  const close = (place: number): void =>
    setQuestions((now) => ({ ...now, answered: Math.max(now.answered, place + 1) }));

  return (
    <AskContext value={ask}>
      {children}
      {questions.asked.map(({ title, words, action, onConfirm }, place) => (
        <Question
          key={place}
          open={place === questions.answered}
          onOpenChange={(open) => {
            if (!open) close(place);
          }}
          title={title}
          action={action}
          late
          onConfirm={onConfirm}
        >
          {words}
        </Question>
      ))}
    </AskContext>
  );
}
