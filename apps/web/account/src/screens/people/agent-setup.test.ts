import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
  AGENT_ORDER,
  KEY_PLACEHOLDER,
  browserSetup,
  executorCloudPrompt,
  setupLines,
  setupPrompt,
  waysOf,
  wayFor,
} from "./agent-setup";
import type { SetupValues } from "./agent-setup";

/** The docs site's Connect an agent page. */
const page = readFileSync(
  new URL("../../../../../docs/src/content/docs/agents.mdx", import.meta.url),
  "utf8",
);

const FENCE = /```[a-z]*\n([\s\S]*?)```/gu;

/** Every line of the page's code blocks, a line continued with `\` joined into one. */
const shellLines = [...page.matchAll(FENCE)].flatMap((block) =>
  (block[1] ?? "")
    .replaceAll(/\\\n\s*/gu, "")
    .split("\n")
    .map((line) => line.trim()),
);

/** Every inline code span of the page outside its code blocks. */
const codeSpans = [...page.replaceAll(FENCE, "").matchAll(/`([^`\n]+)`/gu)].map(
  (span) => span[1] ?? "",
);

/** The page's example address and its placeholder key. */
const DOCS_VALUES: SetupValues = {
  mcpUrl: "http://nas.tailnet.ts.net:8080/mcp",
  publicMcpUrl: null,
  coreUrl: "http://nas.tailnet.ts.net:8080/convex",
  key: null,
};

/** The page's `/mcp` at its example guest address. */
const DOCS_PUBLIC_MCP = "https://lar.example.ts.net/mcp";

const everySetup = AGENT_ORDER.flatMap((agent) =>
  waysOf(agent).map((way) => ({
    agent,
    way,
    lines: setupLines(agent, way, DOCS_VALUES),
  })),
);

describe("the setup lines", () => {
  it.each(everySetup)("match the docs for $agent on $way", ({ lines }) => {
    const commands = [...shellLines, ...codeSpans];

    expect(lines.length).toBeGreaterThan(0);

    for (const line of lines) {
      if (line.kind === "command") {
        expect(commands).toContain(line.text);
      } else {
        expect(page).toContain(line.text);
      }
    }
  });

  it("carry the key made on the page in place of the placeholder", () => {
    const key = "mk_k2abc.s3cr3t";
    const made = { ...DOCS_VALUES, key };

    expect(setupLines("claude", "network", made).map((line) => line.text)).toEqual([
      `claude mcp add --scope user --transport http lar http://nas.tailnet.ts.net:8080/mcp --header "Authorization: Bearer ${key}"`,
    ]);
    expect(setupLines("codex", "network", made).map((line) => line.text)).toContain(
      `export LAR_MCP_KEY=${key}`,
    );
    expect(setupLines("executor", "network", made)).toEqual([
      { label: "URL", text: "http://nas.tailnet.ts.net:8080/mcp", kind: "value" },
      { label: "Header", text: `Authorization: Bearer ${key}`, kind: "value" },
    ]);

    for (const { agent, way } of everySetup) {
      const text = setupLines(agent, way, made)
        .map((line) => line.text)
        .join("\n");

      expect(text).not.toContain(KEY_PLACEHOLDER);
    }
  });

  it("add /mcp at the guest address for Executor and Other once the key works from the internet", () => {
    const key = "mk_k2abc.s3cr3t";
    const internet = { ...DOCS_VALUES, publicMcpUrl: DOCS_PUBLIC_MCP, key };

    for (const agent of ["executor", "other"] as const) {
      expect(setupLines(agent, "network", internet)).toEqual([
        { label: "URL", text: "http://nas.tailnet.ts.net:8080/mcp", kind: "value" },
        { label: "Internet URL", text: DOCS_PUBLIC_MCP, kind: "value" },
        { label: "Header", text: `Authorization: Bearer ${key}`, kind: "value" },
      ]);
    }

    expect(page).toContain(DOCS_PUBLIC_MCP);
    expect(setupLines("claude", "network", internet)).toEqual(
      setupLines("claude", "network", { ...internet, publicMcpUrl: null }),
    );
  });

  it("need no key on this computer, where lar mcp runs as the CLI's sign-in", () => {
    for (const agent of AGENT_ORDER.filter((each) => waysOf(each).includes("computer"))) {
      const lines = setupLines(agent, "computer", { ...DOCS_VALUES, key: "mk_k2abc.s3cr3t" });

      expect(lines.map((line) => line.text).join("\n")).not.toContain("mk_");
      expect(lines).toContainEqual({
        label: "Sign in",
        text: "lar auth login --server http://nas.tailnet.ts.net:8080/convex",
        kind: "command",
      });
    }
  });

  it("sign in with the device code, so the line needs no secret the page does not give", () => {
    for (const agent of AGENT_ORDER.filter((each) => waysOf(each).includes("computer"))) {
      const signIn = setupLines(agent, "computer", DOCS_VALUES).find(
        (line) => line.label === "Sign in",
      );

      expect(signIn?.text).toMatch(/^lar auth login /u);
      expect(signIn?.text).not.toMatch(/--username|--api-key|LAR_PASSWORD|LAR_CORE_API_KEY/u);
    }
  });

  it("reach Executor only over the network", () => {
    expect(waysOf("executor")).toEqual(["network"]);
    expect(wayFor("executor", "computer")).toBe("network");
    expect(setupLines("executor", "computer", DOCS_VALUES)).toEqual(
      setupLines("executor", "network", DOCS_VALUES),
    );
    expect(wayFor("claude", "computer")).toBe("computer");
  });
});

describe("setup prompts", () => {
  it("directs the agent to Executor Cloud’s secure account form and a read-only test", () => {
    const prompt = executorCloudPrompt(DOCS_PUBLIC_MCP);
    expect(prompt).toContain(DOCS_PUBLIC_MCP);
    expect(prompt).toContain("Executor Cloud");
    expect(prompt).toContain("Authorization: Bearer <key>");
    expect(prompt).toContain("secure connection link");
    expect(prompt).toContain("Never ask for it in chat");
    expect(prompt).toContain("read-only");
    expect(prompt).not.toMatch(/mk_|lar auth login|convex/u);
  });

  it.each(["claude", "codex", "other"] as const)(
    "uses the local commands for %s and waits for approval",
    (agent) => {
      const prompt = setupPrompt(agent, DOCS_VALUES.coreUrl);

      for (const line of setupLines(agent, "computer", DOCS_VALUES)) {
        expect(prompt).toContain(line.text);
      }

      expect(prompt).toContain("wait for my approval");
      expect(prompt).toContain("read-only movie search");
      expect(prompt).not.toMatch(/mk_|--api-key|--username|--scopes|LAR_CORE_API_KEY/u);
    },
  );

  it.each(AGENT_ORDER)("gives %s a household connection without a key", (agent) => {
    const setup = browserSetup(agent, DOCS_VALUES.mcpUrl);

    expect(setup).toContain(DOCS_VALUES.mcpUrl);
    expect(setup).not.toMatch(/--header|--bearer-token|mk_/u);

    if (agent === "claude" || agent === "codex") expect(shellLines).toContain(setup);
    else expect(setup).toBe(DOCS_VALUES.mcpUrl);
  });
});
