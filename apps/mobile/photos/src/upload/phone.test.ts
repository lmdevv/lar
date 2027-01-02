import { describe, expect, it } from "vitest";

import { openPhone } from "./phone";
import type { PhotoSender } from "./phone";
import type { PhoneProgress, ToldProgress } from "./progress";

const server = { mediaUrl: "http://lar.home", convexUrl: "http://lar.home/convex" };

const going = (total: number): PhoneProgress => ({
  total,
  uploaded: 0,
  had: 0,
  restored: 0,
  failed: 0,
  again: 0,
  waiting: total,
  share: 0,
  going: total > 0,
  away: false,
  left: [],
  failures: [],
});

/** What the sender tells of Ann's session with `total` photos on their way, as its `nth` word. */
const told = (nth: number, total: number): ToldProgress => ({
  session: "ann's",
  nth,
  progress: going(total),
});

/** A sender that writes down what it is asked, and whose answers the test gives. */
const fakeSender = () => {
  const asked: Array<string> = [];
  const forgotten = Promise.withResolvers<void>();
  const first = Promise.withResolvers<ToldProgress>();
  const listeners = new Set<(told: ToldProgress) => void>();

  const note =
    (name: string) =>
    (...args: ReadonlyArray<unknown>): Promise<void> => {
      asked.push([name, ...args].join(" "));

      return Promise.resolve();
    };

  const sender: PhotoSender = {
    readSession: async (of) => {
      await note("read")(of);

      return "kept";
    },
    saveSession: note("save"),
    renewSession: async (held) => {
      await note("renew")(held);

      return { kind: "refused" };
    },
    letGoOfSession: note("let go"),
    forget: async () => {
      await note("forget")();
      await forgotten.promise;
    },
    pick: () => Promise.resolve(false),
    progress: () => first.promise,
    tryAgain: note("try again"),
    drop: note("drop"),
    stop: note("stop"),
    clearDone: note("clear done"),
    clear: note("clear"),
    addListener: (_event, listener) => {
      listeners.add(listener);

      return { remove: () => void listeners.delete(listener) };
    },
  };

  return {
    sender,
    asked,
    forgotten,
    first,
    listeners,
    tell: (word: ToldProgress) => {
      for (const listener of listeners) listener(word);
    },
  };
};

describe("the session the sender keeps", () => {
  it("is read, saved, renewed, and let go of there alone", async () => {
    const { sender, asked } = fakeSender();
    const sessions = openPhone(sender, { own: "TEAM.app" }).sessionsOf(server);

    expect(await sessions.getItem("key")).toBe("kept");
    await sessions.setItem("key", "tokens");
    expect(await sessions.renew?.("key", "tokens")).toEqual({ kind: "refused" });
    await sessions.removeItem("key");

    expect(asked).toEqual([
      "read http://lar.home",
      "save http://lar.home http://lar.home/convex tokens TEAM.app",
      "renew tokens",
      "let go",
    ]);
  });

  it("is saved only after the one before it is forgotten", async () => {
    const { sender, asked, forgotten } = fakeSender();
    const phone = openPhone(sender, { own: null });
    const left = phone.forget();
    const saved = phone.sessionsOf(server).setItem("key", "next");

    await Promise.resolve();
    expect(asked).toEqual(["forget"]);

    forgotten.resolve();
    await Promise.all([left, saved]);
    expect(asked).toHaveLength(2);
  });
});

describe("leaving a server", () => {
  it("is over before the next one's session is read", async () => {
    const { sender, asked, forgotten } = fakeSender();
    const phone = openPhone(sender, { own: null });
    const left = phone.forget();
    const read = phone.sessionsOf(server).getItem("key");

    await Promise.resolve();
    expect(asked).toEqual(["forget"]);

    forgotten.resolve();
    await Promise.all([left, read]);
    expect(asked).toEqual(["forget", "read http://lar.home"]);
  });

  it("twice in a row has the next session wait for both", async () => {
    const { sender, asked, forgotten } = fakeSender();
    const phone = openPhone(sender, { own: null });
    const left = [phone.forget(), phone.letGo()];
    const saved = phone.sessionsOf(server).setItem("key", "next");

    await Promise.resolve();
    expect(asked).toEqual(["forget"]);

    forgotten.resolve();
    await Promise.all([...left, saved]);
    expect(asked.map((each) => each.split(" ")[0])).toEqual(["forget", "let", "save"]);
  });
});

describe("signing out", () => {
  it("goes on when what was picked can't be forgotten, and the next sign-in is kept", async () => {
    const { sender, asked, forgotten } = fakeSender();
    const phone = openPhone(sender, { own: null });

    forgotten.reject(new Error("The keychain is locked"));
    await expect(phone.forget()).resolves.toBeUndefined();
    await phone.sessionsOf(server).setItem("key", "next");
    expect(asked).toHaveLength(2);
  });
});

describe("what leaving loses", () => {
  it("is asked of the sender, also when no screen follows the uploads", async () => {
    const { sender, first } = fakeSender();

    first.resolve(told(1, 2));
    expect(await openPhone(sender, { own: null }).loss()).toBe("2 photos won’t be uploaded.");
  });

  it("is asked only once what was left before is forgotten", async () => {
    const { sender, first, forgotten } = fakeSender();
    let isAsked = false;

    const progress = () => {
      isAsked = true;

      return first.promise;
    };

    const phone = openPhone({ ...sender, progress }, { own: null });
    const left = phone.forget();
    const said = phone.loss();

    await new Promise(setImmediate);
    expect(isAsked).toBe(false);

    forgotten.resolve();
    first.resolve(told(1, 0));
    await left;
    expect(await said).toBeNull();
  });

  it("is said without a number when the sender can't tell", async () => {
    const { sender, first } = fakeSender();

    first.reject(new Error("The files can't be opened"));
    expect(await openPhone(sender, { own: null }).loss()).toBe(
      "Photos still waiting won’t be uploaded.",
    );
  });
});

describe("how the uploads go", () => {
  it("is asked once, then heard, and a late answer does not undo what was heard", async () => {
    const { sender, first, listeners, tell } = fakeSender();
    const phone = openPhone(sender, { own: null });
    const seen: Array<number> = [];
    const stop = phone.subscribe(() => seen.push(phone.progressIn("ann's").total));
    const stopOther = phone.subscribe(() => undefined);

    expect(listeners.size).toBe(1);
    tell(told(2, 3));
    first.resolve(told(1, 1));
    await new Promise(setImmediate);
    expect(seen).toEqual([3]);

    stopOther();
    expect(listeners.size).toBe(1);
    tell(told(3, 4));
    expect(seen).toEqual([3, 4]);

    stop();
    expect(listeners.size).toBe(0);
  });

  it("is what the sender answers when it has told nothing yet", async () => {
    const { sender, first } = fakeSender();
    const phone = openPhone(sender, { own: null });

    phone.subscribe(() => undefined);
    expect(phone.progressIn("ann's").total).toBe(0);
    first.resolve(told(1, 2));
    await new Promise(setImmediate);
    expect(phone.progressIn("ann's").total).toBe(2);
    expect(phone.progressIn("bob's").total).toBe(0);
  });
});
