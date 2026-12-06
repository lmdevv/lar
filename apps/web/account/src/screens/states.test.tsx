import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { BlankPage } from "./states";

describe("states", () => {
  it("shows a busy blank page while waiting", () => {
    expect(renderToStaticMarkup(<BlankPage />)).toContain('aria-busy="true"');
  });
});
