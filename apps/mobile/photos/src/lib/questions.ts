/** A question with one action and a way out of it. */
export interface Question {
  readonly title: string;
  readonly message?: string;
  readonly action: string;
  /** The way out, where "Cancel" could be taken for the action. */
  readonly cancel?: string;
  readonly style?: "default" | "destructive";
}

/**
 * What a question is asked on, such as the person and their server, part by part; null while who asks
 * is not on the screen.
 */
export type Ground = ReadonlyArray<unknown> | null;

/** One question's hold on its ground. */
export interface Asked {
  /** Whether everything is still there that the question was asked on. */
  readonly isHere: () => boolean;
  /** Asks the person. An answer counts only on its ground: without it nothing is asked, or agreed to. */
  readonly agrees: (question: Question) => Promise<boolean>;
}

/** The questions of one place in the app. */
export interface Questions {
  /** Takes hold of what is there now. */
  readonly stand: () => Asked;
  /**
   * Runs what `ask` comes to, unless its ground is gone by then: an alert stays open over whatever comes
   * after the screen that asked, and its answer would do something to another person or server. While
   * one is open another one on the same ground is not asked, as after a second press.
   */
  readonly confirm: (ask: (asked: Asked) => Promise<(() => void) | null>) => Promise<void>;
}

const isSame = (one: Ground, other: Ground): boolean =>
  one !== null &&
  other !== null &&
  one.length === other.length &&
  one.every((part, nth) => Object.is(part, other[nth]));

/** The questions asked on what `ground` says, which `show` puts to the person. */
export const openQuestions = (
  ground: () => Ground,
  show: (question: Question) => Promise<boolean>,
): Questions => {
  let open: Asked | null = null;

  const stand = (): Asked => {
    const then = ground();
    const isHere = () => isSame(then, ground());

    return {
      isHere,
      agrees: async (question) => isHere() && (await show(question)) && isHere(),
    };
  };

  return {
    stand,
    confirm: async (ask) => {
      if (open?.isHere() === true) return;

      const asked = stand();

      open = asked;

      try {
        const act = await ask(asked);

        if (asked.isHere()) act?.();
      } finally {
        if (open === asked) open = null;
      }
    },
  };
};
