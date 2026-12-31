import { describe, expect, it } from "vitest";

import { isImmutableAssetPath, renderImmutableHeaders } from "./headers";

describe("immutable Cloudflare headers", () => {
  it("matches hashed Astro and Pagefind assets and ignores unhashed or HTML paths", () => {
    expect(isImmutableAssetPath("/_astro/common.EfKsnq4q.css")).toBe(true);
    expect(isImmutableAssetPath("/_astro/fonts/dca90488aeb23d42.woff2")).toBe(true);
    expect(isImmutableAssetPath("/pagefind/pagefind.en_db98a1d35e.pf_meta")).toBe(true);
    expect(isImmutableAssetPath("/pagefind/index/en_f7c41ed.pf_index")).toBe(true);
    expect(isImmutableAssetPath("/pagefind/fragment/en_34de7b4.pf_fragment")).toBe(true);

    expect(isImmutableAssetPath("/")).toBe(false);
    expect(isImmutableAssetPath("/index.html")).toBe(false);
    expect(isImmutableAssetPath("/404.html")).toBe(false);
    expect(isImmutableAssetPath("/pagefind/pagefind.js")).toBe(false);
    expect(isImmutableAssetPath("/pagefind/pagefind-entry.json")).toBe(false);
    expect(isImmutableAssetPath("/pagefind/wasm.en.pagefind")).toBe(false);
    expect(isImmutableAssetPath("/favicon.svg")).toBe(false);
  });

  it("renders sorted exact-path rules without wildcards", () => {
    const rendered = renderImmutableHeaders([
      "/pagefind/index/en_1.pf_index",
      "/index.html",
      "/_astro/b.js",
      "/_astro/a.css",
      "/_astro/a.css",
      "/pagefind/pagefind.js",
      "/pagefind/pagefind.en_1.pf_meta",
    ]);

    expect(rendered).toBe(
      [
        "/_astro/a.css\n  Cache-Control: public, max-age=31536000, immutable",
        "/_astro/b.js\n  Cache-Control: public, max-age=31536000, immutable",
        "/pagefind/index/en_1.pf_index\n  Cache-Control: public, max-age=31536000, immutable",
        "/pagefind/pagefind.en_1.pf_meta\n  Cache-Control: public, max-age=31536000, immutable",
      ].join("\n\n") + "\n",
    );
  });

  it("throws when the asset count exceeds Cloudflare's 100-rule limit", () => {
    const paths = Array.from({ length: 101 }, (_, index) => `/_astro/file-${index}.js`);

    expect(() => renderImmutableHeaders(paths)).toThrow("at most 100 rules");
  });
});
