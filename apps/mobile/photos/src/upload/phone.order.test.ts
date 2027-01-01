import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { openPhone } from "./phone";
import type { PhotoSender } from "./phone";
import { signLabelOf, spokenOf } from "./progress";
import type { PhoneProgress, ToldProgress } from "./progress";

const PEOPLE = ["ann", "bob"] as const;

type Person = (typeof PEOPLE)[number];

interface Session {
  readonly id: string;
  readonly person: Person;
}

/** What the person has on the screen, and how it stops following the uploads. */
interface Screen {
  session: Session | null;
  stop: () => void;
}

const nothing = (): void => undefined;

const progressOf = (names: ReadonlyArray<string>): PhoneProgress => ({
  total: names.length,
  uploaded: 0,
  had: 0,
  restored: 0,
  failed: 0,
  again: 0,
  waiting: names.length,
  share: 0,
  going: names.length > 0,
  away: false,
  left: names.map((name) => ({ id: name, name })),
  failures: [],
});

/**
 * The sender as the phone runs it, whose words are late: what it tells waits until `deliver`, and is
 * gone when nobody listens then, and what it answers waits until `answer`.
 */
const lateSender = () => {
  const listeners = new Set<(told: ToldProgress) => void>();
  const answers: Array<(isRead: boolean) => void> = [];
  const truth: Array<ToldProgress> = [];
  let session: Session | null = null;
  let photos: ReadonlyArray<string> = [];
  let sessions = 0;
  let held: ToldProgress | null = null;

  const now = (): ToldProgress => {
    const word = { nth: truth.length, progress: progressOf(photos) };
    const told = session === null ? word : { ...word, session: session.id };

    truth.push(told);

    return told;
  };

  const sender: PhotoSender = {
    readSession: () => Promise.resolve(null),
    saveSession: () => Promise.resolve(),
    renewSession: () => Promise.resolve({ kind: "refused" }),
    letGoOfSession: () => Promise.resolve(),
    forget: () => Promise.resolve(),
    pick: () => Promise.resolve(false),
    progress: () => {
      const told = now();
      const { promise, resolve, reject } = Promise.withResolvers<ToldProgress>();

      answers.push((isRead) => {
        if (isRead) resolve(told);
        else reject(new Error("The files can't be opened"));
      });

      return promise;
    },
    tryAgain: () => Promise.resolve(),
    drop: () => Promise.resolve(),
    stop: () => Promise.resolve(),
    clearDone: () => Promise.resolve(),
    clear: () => Promise.resolve(),
    addListener: (_event, listener) => {
      listeners.add(listener);

      return { remove: () => void listeners.delete(listener) };
    },
  };

  return {
    sender,
    /** Everything there was to tell, in its order. */
    truth,
    session: () => session,
    /** Whose photos stay for them, and nobody else's. */
    signIn: (person: Person) => {
      sessions += 1;
      session = { id: `${person}'s ${String(sessions)}`, person };
      photos = photos.filter((name) => name.startsWith(person));
      held = now();
    },
    end: (forgets: boolean) => {
      session = null;

      if (forgets) photos = [];

      held = now();
    },
    add: () => {
      if (session === null) return;

      photos = [...photos, `${session.person} ${String(truth.length)}.heic`];
      held = now();
    },
    deliver: () => {
      if (held !== null) for (const listener of listeners) listener(held);

      held = null;
    },
    answer: async (nth: number, isRead: boolean) => {
      const [settle] = answers.splice(nth % Math.max(1, answers.length), 1);

      settle?.(isRead);
      await new Promise(setImmediate);
    },
  };
};

/** Does `act` with one after the other, each once the one before is through. */
const inTurn = <A>(all: ReadonlyArray<A>, act: (each: A) => Promise<void>): Promise<void> =>
  all.reduce((before, each) => before.then(() => act(each)), Promise.resolve());

const person = fc.constantFrom(...PEOPLE);

const step = fc.oneof(
  fc.record({ kind: fc.constant("signIn" as const), person }),
  fc.record({ kind: fc.constant("end" as const), forgets: fc.boolean() }),
  fc.record({ kind: fc.constantFrom("add" as const, "deliver" as const, "follow" as const) }),
  fc.record({ kind: fc.constant("answer" as const), nth: fc.nat(5), isRead: fc.boolean() }),
);

describe("how the uploads go, in whatever order the sender's words come", () => {
  it("is shown and spoken to the person whose they are alone, and is the newest in the end", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(step, { maxLength: 40 }), async (steps) => {
        const late = lateSender();
        const phone = openPhone(late.sender, { own: null });
        const screen: Screen = { session: null, stop: nothing };
        let newest = 0;

        // The screens follow the session a while after the sender does.
        const follow = () => {
          if (late.session()?.id === screen.session?.id) return;

          screen.stop();
          newest = 0;
          screen.session = late.session();
          screen.stop = screen.session === null ? nothing : phone.subscribe(check);
        };

        const check = () => {
          if (screen.session === null) return;

          const { id } = screen.session;
          const shown = phone.progressIn(id);

          if (shown.total === 0) expect([spokenOf(shown), signLabelOf(shown)]).toEqual(["", ""]);

          const from = late.truth.findIndex(({ progress }) => progress === shown);

          // Nothing is known yet, or no more, as the session is over.
          if (from === -1) {
            expect(shown.total).toBe(0);

            return;
          }

          expect(late.truth[from]?.session).toBe(id);
          expect(from).toBeGreaterThanOrEqual(newest);
          newest = from;
        };

        await inTurn(steps, async (each) => {
          if (each.kind === "signIn") late.signIn(each.person);
          else if (each.kind === "end") late.end(each.forgets);
          else if (each.kind === "answer") await late.answer(each.nth, each.isRead);
          else if (each.kind === "follow") follow();
          else late[each.kind]();

          check();
        });

        follow();
        await inTurn(steps, () => late.answer(0, true));
        await late.answer(0, true);
        late.deliver();
        check();

        const last = late.truth.at(-1);

        if (screen.session !== null) {
          expect(phone.progressIn(screen.session.id).left).toEqual(last?.progress.left);
        }

        screen.stop();
      }),
      { numRuns: 500 },
    );
  });
});
