/**
 * The lines Connect an agent prints for each agent and each way it reaches Lar, as one table filled
 * with this server's address, the person, and the key made on the page. The README's "Agents over
 * MCP" section gives the same lines with its example address, and a test holds the two together.
 */

/** An agent the page sets up; `other` is any other MCP client. */
export type Agent = "claude" | "codex" | "executor" | "other";

/**
 * How the agent reaches Lar: `computer` runs `lar mcp` beside it as the CLI's sign-in, with no
 * key; `network` reaches `/mcp` over HTTP from anywhere on the home network or tailnet, with browser sign-in or a key.
 */
export type Way = "computer" | "network";

/** What the key reads as in the lines until one is made on the page, as the README writes it. */
export const KEY_PLACEHOLDER = "mk_your_key";

/** What fills the lines. */
export interface SetupValues {
  /** The media service's `/mcp` at the address this page was opened at. */
  readonly mcpUrl: string;
  /**
   * The media service's `/mcp` at the guest address, when the key made on the page works from the
   * internet while the admin allows agents from there; null otherwise.
   */
  readonly publicMcpUrl: string | null;
  /** The core's address, which the CLI signs in to. */
  readonly coreUrl: string;
  /** The key just made on the page, or null for {@link KEY_PLACEHOLDER}. */
  readonly key: string | null;
}

/** One line to paste. */
export interface SetupLine {
  /** A word or two saying what the line is, such as `Sign in` or `URL`. */
  readonly label: string;
  readonly text: string;
  /**
   * A `command` runs as it stands, a whole line of shell; a `value` goes into the agent's own form
   * or into a command of the person's.
   */
  readonly kind: "command" | "value";
}

type Filled = Omit<SetupValues, "key"> & { readonly key: string };

/** A line for `values`, or null when they leave it out. */
type LineOf = (values: Filled) => SetupLine | null;

const command =
  (label: string, text: (values: Filled) => string): LineOf =>
  (values) => ({ label, text: text(values), kind: "command" });

const value =
  (label: string, text: (values: Filled) => string): LineOf =>
  (values) => ({ label, text: text(values), kind: "value" });

const install = "npm install -g @lmdevv/lar";

const signIn = (coreUrl: string) => `lar auth login --server ${coreUrl}`;

const local = {
  claude: "claude mcp add --scope user lar -- lar mcp",
  codex: "codex mcp add lar -- lar mcp",
  other: "lar mcp",
};

/** The household connection to register before opening browser sign-in. */
export const browserSetup = (agent: Agent, mcpUrl: string): string => {
  if (agent === "claude") return `claude mcp add --scope user --transport http lar ${mcpUrl}`;

  if (agent === "codex") return `codex mcp add lar --url ${mcpUrl}`;

  return mcpUrl;
};

const INSTALL = command("Install", () => install);

/**
 * The CLI's device-code sign-in: it prints a code and waits until the person approves it from a
 * signed-in device, such as this account page's Approve a device, so it asks for nothing here.
 */
const SIGN_IN = command("Sign in", ({ coreUrl }) => signIn(coreUrl));

const MCP_URL = value("URL", ({ mcpUrl }) => mcpUrl);

/** `/mcp` at the guest address, for an agent in the cloud, once the key works from the internet. */
const PUBLIC_MCP_URL: LineOf = ({ publicMcpUrl }) =>
  publicMcpUrl === null ? null : { label: "Internet URL", text: publicMcpUrl, kind: "value" };

const HEADER = value("Header", ({ key }) => `Authorization: Bearer ${key}`);

/** Only the household address and public commands belong in text pasted into a chat. */
export const setupPrompt = (agent: keyof typeof local, coreUrl: string): string => {
  const add =
    agent === "other"
      ? "Configure a local MCP server named lar that runs `lar mcp`."
      : `Add the server with \`${local[agent]}\`.`;

  return [
    "Set up Lar MCP on this computer.",
    `If the Lar CLI is missing, run \`${install}\`.`,
    `Run \`${signIn(coreUrl)}\`. Keep it running, show me the device code and approval link if available, and wait for my approval.`,
    add,
    "Test with a read-only movie search. Never ask for a password or API key.",
  ].join(" ");
};

/** The Cloud setup prompt takes only the public endpoint. Executor collects the key separately. */
export const executorCloudPrompt = (publicMcpUrl: string): string =>
  [
    `Connect Lar to Executor Cloud at ${publicMcpUrl} using a private MCP app named Lar.`,
    "Reuse a matching app if one exists. Use mcpRouter from apps/mcp with a per-user API key stored in Executor.",
    "Send Authorization: Bearer <key> only to this endpoint. Do not use OAuth.",
    "Give me Executor’s secure connection link and wait for me to enter the key. Never ask for it in chat or put it in code or logs.",
    "Then list the available tools and test a read-only search if permitted.",
  ].join(" ");

/** Each agent's lines for each way it can reach Lar; Executor reaches it only over HTTP. */
const SETUPS: Readonly<
  Record<
    Agent,
    { readonly computer: ReadonlyArray<LineOf> | null; readonly network: ReadonlyArray<LineOf> }
  >
> = {
  claude: {
    computer: [INSTALL, SIGN_IN, command("Add", () => local.claude)],
    network: [
      command(
        "Add",
        ({ mcpUrl, key }) =>
          `${browserSetup("claude", mcpUrl)} --header "Authorization: Bearer ${key}"`,
      ),
    ],
  },
  codex: {
    computer: [INSTALL, SIGN_IN, command("Add", () => local.codex)],
    network: [
      command(
        "Add",
        ({ mcpUrl }) => `${browserSetup("codex", mcpUrl)} --bearer-token-env-var LAR_MCP_KEY`,
      ),
      command("Key", ({ key }) => `export LAR_MCP_KEY=${key}`),
    ],
  },
  executor: { computer: null, network: [MCP_URL, PUBLIC_MCP_URL, HEADER] },
  other: {
    computer: [INSTALL, SIGN_IN, command("Run", () => local.other)],
    network: [MCP_URL, PUBLIC_MCP_URL, HEADER],
  },
};

/** The agents in the order the page offers them. */
export const AGENT_ORDER: ReadonlyArray<Agent> = ["claude", "codex", "executor", "other"];

/** What the page calls each agent, and the name a key made for it starts with. */
export const AGENT_NAMES: Readonly<
  Record<Agent, { readonly label: string; readonly keyName: string }>
> = {
  claude: { label: "Claude Code", keyName: "Claude Code" },
  codex: { label: "Codex", keyName: "Codex" },
  executor: { label: "Executor", keyName: "Executor" },
  other: { label: "Other", keyName: "MCP client" },
};

/** The ways `agent` can reach Lar: both, or only over the network for Executor. */
export const waysOf = (agent: Agent): ReadonlyArray<Way> =>
  SETUPS[agent].computer === null ? ["network"] : ["computer", "network"];

/** The way the page shows for `agent` when `way` was picked: `way`, unless the agent lacks it. */
export const wayFor = (agent: Agent, way: Way): Way =>
  waysOf(agent).includes(way) ? way : "network";

/** The lines that connect `agent` the way {@link wayFor} gives, filled with `values`. */
export const setupLines = (
  agent: Agent,
  way: Way,
  values: SetupValues,
): ReadonlyArray<SetupLine> => {
  const setup = SETUPS[agent];
  const lines = wayFor(agent, way) === "computer" ? (setup.computer ?? []) : setup.network;
  const filled = { ...values, key: values.key ?? KEY_PLACEHOLDER };

  return lines.flatMap((line) => line(filled) ?? []);
};

/** The `lar` agent skill as the release `release` ships it, which teaches an agent the CLI. */
export const skillUrl = (release: string): string =>
  `https://github.com/lmdevv/lar/tree/v${release}/apps/cli/skills/lar`;
