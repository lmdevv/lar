/**
 * Resolves once `work` settles, or `ms` milliseconds from now if it hasn't by then; never rejects.
 * For a route loader that waits for data only briefly, and opens its screen without it after.
 */
export const settledWithin = (ms: number, work: Promise<unknown>): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);

    const settle = (): void => {
      clearTimeout(timer);
      resolve();
    };

    work.then(settle, settle);
  });
