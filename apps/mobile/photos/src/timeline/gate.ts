/**
 * Holds back the pictures of tiles that are drawn while the timeline goes by too fast to see them.
 * Those show their blur, and most are gone again before anything was asked for.
 */
export interface Gate {
  readonly isOpen: () => boolean;
  /** Opens or closes it. Whoever waits is let in at once as it opens. */
  readonly set: (open: boolean) => void;
  /** Calls `enter` once it is open, unless what this returns is called before. */
  readonly wait: (enter: () => void) => () => void;
}

export const makeGate = (): Gate => {
  const waiting = new Set<() => void>();
  let open = true;

  return {
    isOpen: () => open,
    set: (next) => {
      open = next;

      if (!open) return;

      for (const enter of waiting) {
        waiting.delete(enter);
        enter();
      }
    },
    wait: (enter) => {
      const entry = (): void => enter();

      if (open) enter();
      else waiting.add(entry);

      return () => void waiting.delete(entry);
    },
  };
};
