import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { Episodes, retryOf } from "./episodes";

const retry = () => undefined;

const failure = { message: "Offline", error: { _tag: "Offline" }, retry } as const;

describe("a season's episodes that didn't load", () => {
  it("offers to load the season again after its first page failed", () => {
    expect(retryOf({ status: "failed", ...failure })).toBe(retry);
  });

  it("keeps the loaded rows and offers to load the rest after a later page failed", () => {
    expect(retryOf({ status: "ready", rows: [1], next: { kind: "failed", ...failure } })).toBe(
      retry,
    );
  });

  it("offers nothing while the season loads or once it is whole", () => {
    expect(retryOf({ status: "loading" })).toBeNull();
    expect(retryOf({ status: "ready", rows: [1], next: { kind: "done" } })).toBeNull();
  });

  it.each([false, true])("says so with Try again on the page (phone: %s)", (phone) => {
    const html = renderToStaticMarkup(
      <Episodes
        seasons={[]}
        seasonNumber={1}
        onSeason={() => undefined}
        phone={phone}
        rows={[]}
        retry={retry}
      >
        {() => null}
      </Episodes>,
    );

    expect(html).toContain("Episodes didn&#x27;t load");
    expect(html).toContain("Try again");
  });
});
