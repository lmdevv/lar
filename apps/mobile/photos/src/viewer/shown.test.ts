import { NotFound, RateLimited } from "@lar-media/contracts/errors";
import { expect, it } from "vitest";

import { shownOf } from "./shown";

const retry = (): void => undefined;

it("is gone only when the server says that there is no such photo", () => {
  const gone = new NotFound({ message: "No such photo" });
  const busy = new RateLimited({ message: "Too many" });

  expect(shownOf({ status: "error", error: gone, retry })).toEqual({ detail: null, isGone: true });
  expect(shownOf({ status: "error", error: busy, retry })).toEqual({ detail: null, isGone: false });
  expect(shownOf({ status: "loading" })).toEqual({ detail: null, isGone: false });
});
