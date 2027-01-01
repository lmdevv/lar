import { expect, it } from "vitest";

import { signOutOf } from "./sign-out";

it("signs out only once the phone forgot the photos on their way, and is done once the session ended", async () => {
  const done: Array<string> = [];
  const forgotten = Promise.withResolvers<void>();
  const ended = Promise.withResolvers<void>();

  const out = signOutOf(
    {
      forget: async () => {
        done.push("forget");
        await forgotten.promise;
      },
    },
    {
      signOut: async () => {
        done.push("sign out");
        await ended.promise;
      },
    },
  ).then(() => done.push("out"));

  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(done).toEqual(["forget"]);

  forgotten.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(done).toEqual(["forget", "sign out"]);

  ended.resolve();
  await out;
  expect(done).toEqual(["forget", "sign out", "out"]);
});
