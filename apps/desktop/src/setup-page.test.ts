import { Option } from "effect";
import { describe, expect, it } from "vitest";

import { APP_IDS } from "./brands";
import { parseServerOrigin } from "./server-address";
import { parseSetupQuery, setupSearch } from "./setup-page";
import type { SetupPage } from "./setup-page";

const server = Option.getOrThrow(parseServerOrigin("http://[fd00::5]:8080"));

describe("setup page query", () => {
  it("reads back every page it writes", () => {
    const pages = APP_IDS.flatMap((app): ReadonlyArray<SetupPage> => [
      { app, state: { kind: "connect", server: null } },
      { app, state: { kind: "connect", server } },
      { app, state: { kind: "unreachable", server } },
    ]);

    for (const page of pages) {
      expect(parseSetupQuery(`?${setupSearch(page)}`)).toStrictEqual(page);
    }
  });

  it("reads anything else as no page", () => {
    for (const search of [
      "",
      "?app=movies",
      "?app=books&state=connect",
      "?app=music&state=unreachable",
      "?app=music&state=unreachable&server=http://nas/music/",
      "?app=music&state=lost&server=http://nas",
    ]) {
      expect(parseSetupQuery(search)).toBeNull();
    }
  });

  it("drops a server that is not an origin from the address field", () => {
    expect(parseSetupQuery("?app=movies&state=connect&server=nas")).toStrictEqual({
      app: "movies",
      state: { kind: "connect", server: null },
    });
  });
});
