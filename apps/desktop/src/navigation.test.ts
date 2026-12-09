import { Option } from "effect";
import { assert, pre, property, stringMatching, webPath } from "fast-check";
import { describe, expect, it } from "vitest";

import { BRANDS } from "./brands";
import { destinationOf } from "./navigation";
import { parseServerOrigin } from "./server-address";
import type { ServerOrigin } from "./server-address";

const serverAt = (text: string): ServerOrigin =>
  Option.getOrThrowWith(parseServerOrigin(text), () => new Error(`${text} is not an origin`));

const server = serverAt("https://nas.tailnet.ts.net");

const kindFrom = (app: keyof typeof BRANDS, url: string): string =>
  destinationOf(BRANDS[app], server, url).kind;

describe("destinationOf", () => {
  it("keeps the app's own client, the account's pages, and the root in the window", () => {
    for (const app of ["movies", "music"] as const) {
      expect(kindFrom(app, `${server}${BRANDS[app].path}title/x?play=1`)).toBe("app");
      expect(kindFrom(app, `${server}${BRANDS[app].path.replace(/\/$/u, "")}`)).toBe("app");

      for (const path of ["/", "/settings", "/admin/users", "/device", "/invite#code", "/guest"]) {
        expect(kindFrom(app, `${server}${path}`)).toBe("app");
      }
    }
  });

  it("sends the account's app picker back to this app, with any slash or case", () => {
    for (const app of ["movies", "music"] as const) {
      for (const path of ["/home", "/home/", "/HOME", "/Home/?from=sign-in"]) {
        expect(kindFrom(app, `${server}${path}`)).toBe("home");
      }

      expect(kindFrom(app, `${server}/home/x`)).toBe("app");
      expect(kindFrom(app, `${server}/homes`)).toBe("app");
    }
  });

  it("opens the other app's client on this server in the browser", () => {
    expect(kindFrom("movies", `${server}/music/`)).toBe("browser");
    expect(kindFrom("movies", `${server}/music`)).toBe("browser");
    expect(kindFrom("movies", `${server}/music/album/1`)).toBe("browser");
    expect(kindFrom("music", `${server}/movies/`)).toBe("browser");
    expect(kindFrom("music", `${server}/movies/title/x`)).toBe("browser");
    expect(kindFrom("movies", `${server}/musical`)).toBe("app");
  });

  it("opens other origins and mail in the browser, lookalikes included", () => {
    for (const url of [
      "https://example.com/",
      "https://nas.tailnet.ts.net.example.com/movies/",
      "https://nas.tailnet.ts.net@example.com/movies/",
      "http://nas.tailnet.ts.net/movies/",
      "https://nas.tailnet.ts.net:8443/movies/",
      "https://other.tailnet.ts.net/home",
      "mailto:owner@example.com",
    ]) {
      expect(kindFrom("movies", url)).toBe("browser");
    }
  });

  it("blocks every other scheme and text that is not a URL", () => {
    for (const url of [
      "file:///etc/passwd",
      "javascript:alert(1)",
      "data:text/html,hi",
      "smb://nas/share",
      "lar://open",
      "not a url",
    ]) {
      expect(kindFrom("movies", url)).toBe("blocked");
    }
  });

  it("never sends a scheme other than http, https, or mailto out of the app", () => {
    assert(
      property(stringMatching(/^[a-z][a-z0-9+.-]{0,10}$/u), webPath(), (scheme, path) => {
        pre(!["http", "https", "mailto"].includes(scheme));

        expect(kindFrom("music", `${scheme}://nas.tailnet.ts.net${path}`)).toBe("blocked");
      }),
    );
  });
});
