import { ProtocolError, TransportError } from "@lar-media/sdk/effect";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { ReleaseLine } from "@lar-media/ui/components/release-line";

import { describeFailure } from "./failure";
import { noteServerRelease, reloadOffer, THIS_RELEASE } from "./server-release";

/** A release other than this page's, as a server updated under an open tab names it. */
const NEWER = `${THIS_RELEASE}-next.1`;

const unreadable = new ProtocolError({
  operation: "movies.titles.get",
  message: "Protocol error in movies.titles.get: the result does not match the contract",
  cause: null,
});

describe("the reload offer", () => {
  it("offers a reload for any release other than this page's, older ones included", () => {
    for (const server of ["0.99.0", "0.1.0", NEWER]) {
      expect(reloadOffer(server)).toBe(`Lar ${server} is ready`);
    }
  });

  it("offers nothing while the releases match or the server's is unknown", () => {
    expect([reloadOffer(THIS_RELEASE), reloadOffer(undefined)]).toEqual([null, null]);
  });
});

describe("the failure line", () => {
  it("asks for a reload for an answer the page can't read while the server runs another release", () => {
    noteServerRelease(NEWER);

    expect(describeFailure(unreadable)).toBe("Lar was updated. Reload this page.");
    expect(
      describeFailure(
        new TransportError({ operation: "movies.titles.get", message: "offline", cause: null }),
      ),
    ).toBe("Can't reach the server. Check the connection and try again.");
  });

  it("stays generic while the releases match, which means a bug", () => {
    noteServerRelease(THIS_RELEASE);

    expect(describeFailure(unreadable)).toBe("Something went wrong. Try again.");
  });
});

describe("ReleaseLine", () => {
  it("names both releases and offers a reload while they differ", () => {
    noteServerRelease(NEWER);

    const line = renderToStaticMarkup(<ReleaseLine />);

    expect(line).toContain(`App ${THIS_RELEASE} · Server ${NEWER}`);
    expect(line).toContain('aria-label="Reload"');
  });

  it("offers no reload while they match", () => {
    noteServerRelease(THIS_RELEASE);

    const line = renderToStaticMarkup(<ReleaseLine />);

    expect(line).toContain(`App ${THIS_RELEASE} · Server ${THIS_RELEASE}`);
    expect(line).not.toContain("Reload");
  });
});
