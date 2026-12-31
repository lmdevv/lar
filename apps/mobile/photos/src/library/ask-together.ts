/**
 * Asks why pictures failed. Hundreds can fail at once, as when the pass ends or the server is away,
 * and then one answer is true of them all.
 */
import type { Help, PictureFailure } from "@lar-media/photos-core/tries";

type WhyFailed = Help["whyFailed"];

/** How many questions are with the server at once. */
const MOST = 4;

/** The failures that are of the pass or the server, and not of one file. */
const isOfAll = (why: PictureFailure): boolean => why === "refused" || why === "unavailable";

interface Waiting {
  readonly address: string;
  readonly signal: AbortSignal;
  readonly settle: (why: PictureFailure) => void;
}

/**
 * Has `ask` asked for a few pictures at a time. An answer that is of the pass or the server is also
 * the answer for every picture that waited as the question went out. One that came later may have
 * another pass, and is asked for itself.
 */
export const askTogether = (ask: WhyFailed): WhyFailed => {
  const waiting = new Set<Waiting>();
  let asking = 0;

  const answer = async ({ address, signal, settle }: Waiting): Promise<void> => {
    const others = [...waiting];
    const why = await ask(address, signal);

    settle(why);

    // Once nobody waits for it, a question is given up, which says nothing of the server.
    if (signal.aborted || !isOfAll(why)) return;

    for (const other of others) {
      if (waiting.delete(other)) other.settle(why);
    }
  };

  const goOn = async (): Promise<void> => {
    const [next] = waiting;

    if (next === undefined || asking >= MOST) return;

    waiting.delete(next);
    asking += 1;
    await answer(next).finally(() => (asking -= 1));
    await goOn();
  };

  return (address, signal) =>
    new Promise((settle) => {
      const one: Waiting = { address, signal, settle };

      waiting.add(one);

      signal.addEventListener("abort", () => {
        if (waiting.delete(one)) settle("unavailable");
      });

      void goOn();
    });
};
