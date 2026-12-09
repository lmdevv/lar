import { Brand } from "effect";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { disabledButton, noop, textOf } from "@/components/admin/testing";

import { ConnectAgentView } from "./agents";
import type { MadeKey } from "./agents";
import type { KeyRow } from "./credentials";

const keyId = Brand.nominal<KeyRow["keyId"]>();

const SECRET = "mk_k2abcdefgh.s3cr3t-s3cr3t";

const view = (props: Partial<Parameters<typeof ConnectAgentView>[0]> = {}) => (
  <ConnectAgentView
    agent="claude"
    way="computer"
    values={{ mcpUrl: "http://lar.test/mcp", coreUrl: "http://lar.test/convex" }}
    grantable={["account", "movies:read", "movies:play", "music:read", "music:play"]}
    made={null}
    creating={false}
    release="0.13.0"
    onAgent={noop}
    onWay={noop}
    onCreate={noop}
    onDone={noop}
    {...props}
  />
);

const made: MadeKey = {
  request: { name: "Codex", scopes: ["music:read"], expiresInDays: 30 },
  created: { keyId: keyId("k2"), key: SECRET, expiresAt: null },
};

/** The buttons the view draws pressed. */
const pressed = (html: string): ReadonlyArray<string> =>
  [...html.matchAll(/<button[^>]*aria-pressed="true"[^>]*>(.*?)<\/button>/gu)].map((match) =>
    (match[1] ?? "").replaceAll(/<[^>]+>/gu, ""),
  );

/** The names of the view's Copy buttons, as a screen reader announces them. */
const copyNames = (html: string): ReadonlyArray<string> =>
  [...html.matchAll(/<button[^>]*aria-label="(Copy [^"]*)"/gu)].map((match) => match[1] ?? "");

describe("ConnectAgentView", () => {
  it("offers the four agents and both ways, the picked ones pressed", () => {
    const html = renderToStaticMarkup(view({ agent: "codex", way: "network" }));
    const text = textOf(view());

    for (const label of ["Claude Code", "Codex", "Executor", "Other"])
      expect(text).toContain(label);

    expect(pressed(html)).toEqual(["Codex", "Home or tailnet"]);
    expect(text).toContain("This computer");
  });

  it("sets up this computer with the CLI's sign-in, no key, and links the skill", () => {
    const html = renderToStaticMarkup(view());
    const text = textOf(view());

    expect(text).toContain("npm install -g @lmdevv/lar");
    expect(text).toContain("lar auth login --server http://lar.test/convex Copy");
    expect(text).toContain("claude mcp add --scope user lar -- lar mcp");
    expect(text).not.toContain("Create key");
    expect(text).not.toContain("mk_");
    expect(html).toContain('href="https://github.com/lmdevv/lar/tree/v0.13.0/apps/cli/skills/lar"');
  });

  it("makes the key on the page over the network, named for the agent, with the placeholder until then", () => {
    const html = renderToStaticMarkup(view({ agent: "codex", way: "network" }));
    const text = textOf(view({ agent: "codex", way: "network" }));

    expect(text).toContain("Create key");
    expect(html).toMatch(/<input[^>]*value="Codex"/u);
    expect(disabledButton(view({ way: "network", creating: true }), "Create key")).toBe(true);
    expect(text).toContain(
      "codex mcp add lar --url http://lar.test/mcp --bearer-token-env-var LAR_MCP_KEY",
    );
    expect(text).toContain("export LAR_MCP_KEY=mk_your_key");
    expect(text).not.toContain("Cancel");
    expect(html).not.toContain("skills/lar");
  });

  it("puts the key just made into the setup once, with its scopes, in place of the form", () => {
    const text = textOf(view({ agent: "codex", way: "network", made }));

    expect(text).toContain(`export LAR_MCP_KEY=${SECRET}`);
    expect(text).not.toContain("mk_your_key");
    expect(text).not.toContain("Create key");
    expect(text).toContain("Codex Browse music · Never expires");
    expect(text).toContain("It shows only this once.");
    expect(text.split(SECRET)).toHaveLength(2);
  });

  it("keeps the key off this computer's setup even while one was just made", () => {
    expect(textOf(view({ agent: "codex", way: "computer", made }))).not.toContain(SECRET);
  });

  it("connects Executor and other clients by the URL and the header", () => {
    const executor = textOf(view({ agent: "executor", way: "computer", made }));

    expect(executor).not.toContain("This computer");
    expect(executor).toContain("URL http://lar.test/mcp Copy");
    expect(executor).toContain(`Header Authorization: Bearer ${SECRET} Copy`);

    const other = textOf(view({ agent: "other", way: "network" }));

    expect(other).toContain("Header Authorization: Bearer mk_your_key Copy");
    expect(textOf(view({ agent: "other", way: "computer" }))).toContain("Run lar mcp Copy");
  });

  it("names each Copy button for the line it copies", () => {
    expect(copyNames(renderToStaticMarkup(view()))).toEqual([
      "Copy Install",
      "Copy Sign in",
      "Copy Add",
    ]);
    expect(copyNames(renderToStaticMarkup(view({ agent: "executor" })))).toEqual([
      "Copy URL",
      "Copy Header",
    ]);
  });
});

describe("the setup lines on a narrow screen", () => {
  it("keep each flag on one line, so `--` never splits", () => {
    const html = renderToStaticMarkup(view());

    expect(html).toContain('<span class="whitespace-nowrap">--scope</span>');
    expect(html).toContain('<span class="whitespace-nowrap">--</span>');
  });
});
