import { usePlatform, usePlatformQuery } from "@lar-media/sdk/react";
import { Button } from "@lar-media/ui/components/button";
import { THIS_RELEASE } from "@lar-media/ui/lib/server-release";
import { CloudIcon, HouseWifiIcon, LaptopIcon } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useState } from "react";

import { useActions } from "@/components/admin/action";
import {
  CopyButton,
  CopyField,
  ItemRow,
  Muted,
  Notice,
  OutLink,
  Section,
  formatTime,
} from "@/components/admin/parts";
import { PageHeader } from "@/components/page-header";
import { useMe } from "@/session/me";

import {
  AGENT_NAMES,
  AGENT_ORDER,
  browserSetup,
  executorCloudPrompt,
  setupLines,
  setupPrompt,
  skillUrl,
  waysOf,
  wayFor,
} from "./agent-setup";
import type { Agent, SetupValues, Way } from "./agent-setup";
import {
  CreateKeyForm,
  HOME_ONLY,
  SWITCH_FAILED,
  isKeyScope,
  makeKey,
  scopeLabels,
} from "./credentials";
import type { KeyScope, MadeKey, NewKey } from "./credentials";

/** The key list's first page, newest first, which holds a key this page just made. */
const NEWEST_KEYS = { paginationOpts: { numItems: 50, cursor: null } };

type ExecutorHost = "local" | "cloud";

/** Each way an agent reaches Lar, as its button shows it. */
const WAYS: Readonly<Record<Way, { readonly label: string; readonly icon: LucideIcon }>> = {
  computer: { label: "This computer", icon: LaptopIcon },
  network: { label: "Home or tailnet", icon: HouseWifiIcon },
};

/**
 * Connect an agent: pick the agent and how it reaches Lar, make its key here when it needs one,
 * and copy its setup. The key's secret lives only in this page's memory, so it shows in the setup
 * until the person leaves or presses Done.
 */
export function ConnectAgentScreen({
  mcpUrl,
  coreUrl,
}: {
  /** The media service's `/mcp` at the household's address. */
  readonly mcpUrl: string;
  /** The core's address, which the CLI signs in to. */
  readonly coreUrl: string;
}) {
  const platform = usePlatform();
  const me = useMe();
  const agents = usePlatformQuery(platform.core.server.agents.status);
  const actions = useActions<"create">();
  const [agent, setAgent] = useState<Agent>("claude");
  const [way, setWay] = useState<Way>("computer");
  const [executorHost, setExecutorHost] = useState<ExecutorHost>("local");
  const [made, setMade] = useState<MadeKey | null>(null);

  const keys = usePlatformQuery(
    platform.core.auth.apiKeys.list,
    ...(made === null ? (["skip"] as const) : [NEWEST_KEYS]),
  );

  const listed =
    keys.status === "success" && made !== null
      ? keys.data.page.find((key) => key.keyId === made.created.keyId)
      : undefined;

  return (
    <ConnectAgentView
      agent={agent}
      way={way}
      executorHost={executorHost}
      onExecutorHost={setExecutorHost}
      values={{ mcpUrl, coreUrl }}
      publicAddress={
        agents.status === "success" && agents.data.internet ? agents.data.address : null
      }
      madeSwitch={listed === undefined ? null : listed.internet}
      grantable={me.scopes.filter(isKeyScope)}
      made={made}
      creating={actions.running === "create"}
      release={THIS_RELEASE}
      onAgent={setAgent}
      onWay={setWay}
      onCreate={(request, internet) => {
        void (async () => {
          const created = await actions.run("create", () =>
            makeKey(platform.core.auth.apiKeys, request, internet),
          );

          if (created !== undefined) setMade(created);
        })();
      }}
      onDone={() => setMade(null)}
    />
  );
}

/** Offers local setup, household OAuth, or a public API-key connection for Executor Cloud. */
export function ConnectAgentView({
  agent,
  way,
  executorHost,
  onExecutorHost,
  values,
  publicAddress,
  madeSwitch,
  grantable,
  made,
  creating,
  release,
  onAgent,
  onWay,
  onCreate,
  onDone,
}: {
  readonly agent: Agent;
  /** The way last picked for clients other than Executor. */
  readonly way: Way;
  readonly executorHost: ExecutorHost;
  readonly onExecutorHost: (host: ExecutorHost) => void;
  readonly values: Omit<SetupValues, "key" | "publicMcpUrl">;
  /**
   * The guest address while the admin lets agents in from the internet, else null: Create key then
   * offers the switch, and a key switched on adds `/mcp` there to the setup.
   */
  readonly publicAddress: string | null;
  /**
   * Whether the key just made works from the internet now, by the live key list, which turns it off
   * when its owner switches it off or the setting goes off; null until the list holds the key.
   */
  readonly madeSwitch: boolean | null;
  /** The scopes this session holds, the only ones a new key may hold. */
  readonly grantable: ReadonlyArray<KeyScope>;
  readonly made: MadeKey | null;
  readonly creating: boolean;
  /** The release the skill link points at. */
  readonly release: string;
  readonly onAgent: (agent: Agent) => void;
  readonly onWay: (way: Way) => void;
  readonly onCreate: (key: NewKey, internet: boolean) => void;
  readonly onDone: () => void;
}) {
  const shown = wayFor(agent, way);
  const ways = waysOf(agent);
  const cloud = agent === "executor" && executorHost === "cloud";

  const internetUrl = publicAddress === null ? null : `${publicAddress}/mcp`;
  const publicMcpUrl = made !== null && madeSwitch === true ? internetUrl : null;

  // Said as the key list says it, unless the failed switch already says so.
  const homeOnly =
    publicAddress !== null && made !== null && madeSwitch === false && made.internet !== "failed";

  const lines = cloud
    ? []
    : setupLines(agent, shown, { ...values, publicMcpUrl, key: made?.created.key ?? null });

  const createKey =
    cloud && internetUrl === null ? null : (
      <CreateKeyForm
        grantable={grantable}
        internetAccess={publicAddress === null ? "hidden" : cloud ? "required" : "optional"}
        pending={creating}
        defaultName={cloud ? "Executor Cloud" : AGENT_NAMES[agent].keyName}
        onCreate={onCreate}
      />
    );

  const manual = (
    <ol aria-label="Setup" className="flex min-w-0 flex-col gap-3">
      {lines.map((line) => (
        <li key={line.label} className="flex min-w-0 flex-col gap-1.5">
          <span className="font-sans text-label/label font-medium text-text-muted">
            {line.label}
          </span>
          <CopyField value={line.text} label={line.label} wraps />
        </li>
      ))}
    </ol>
  );

  return (
    <>
      <PageHeader title="Connect an agent" />
      <Section title="Agent">
        <Choices
          label="Agent"
          value={agent}
          options={AGENT_ORDER.map((each) => ({ value: each, label: AGENT_NAMES[each].label }))}
          onChange={onAgent}
        />
        {agent === "executor" ? (
          <Choices
            label="Runs on"
            value={executorHost}
            options={[
              { value: "local", label: "Executor Local", icon: LaptopIcon },
              { value: "cloud", label: "Executor Cloud", icon: CloudIcon },
            ]}
            onChange={onExecutorHost}
          />
        ) : (
          <Choices
            label="Runs on"
            value={shown}
            options={ways.map((each) => ({
              value: each,
              label: WAYS[each].label,
              icon: WAYS[each].icon,
            }))}
            onChange={onWay}
          />
        )}
      </Section>
      {cloud ? (
        <Section title="Setup prompt">
          <CloudSetup internetUrl={internetUrl} keyReady={made === null || madeSwitch === true} />
        </Section>
      ) : null}
      {shown === "computer" && agent !== "executor" ? (
        <Section title="Setup prompt">
          <LocalSetup key={agent} agent={agent} coreUrl={values.coreUrl} />
          <details>
            <summary className="cursor-pointer text-label/label font-medium text-text">
              Manual setup
            </summary>
            <div className="mt-4 flex min-w-0 flex-col gap-4">
              {manual}
              <OutLink href={skillUrl(release)}>CLI skill</OutLink>
            </div>
          </details>
        </Section>
      ) : made === null && cloud ? (
        createKey
      ) : made === null ? (
        <>
          <Section title="Connect with OAuth">
            <Muted>{BROWSER_STEPS[agent]}</Muted>
            <CopyField
              key={agent}
              value={browserSetup(agent, values.mcpUrl)}
              label={agent === "claude" || agent === "codex" ? "OAuth command" : "MCP URL"}
              wraps
            />
            <Muted>
              Your browser and the agent must both reach this household address. Review the
              callback, choose permissions and an expiry, then select Approve.
            </Muted>
          </Section>
          <details key={agent} className="border-t border-hairline pt-6">
            <summary className="cursor-pointer text-label/label font-medium text-text">
              Use an API key instead
            </summary>
            <div className="mt-6 flex min-w-0 flex-col gap-8">
              {createKey}
              <Section title="Manual setup">
                <Muted>
                  Already have a key? Replace mk_your_key with it. {KEY_STEPS[agent]}
                  Keep keys out of chat.
                </Muted>
                {manual}
              </Section>
            </div>
          </details>
        </>
      ) : (
        <Section title="Key created">
          <ItemRow
            title={made.request.name}
            facts={[
              scopeLabels(made.request.scopes),
              made.created.expiresAt === null
                ? "Never expires"
                : `Works until ${formatTime(made.created.expiresAt)}`,
            ].join(" · ")}
            actions={
              <Button variant="ghost" size="row" onClick={onDone}>
                Done
              </Button>
            }
          />
          <Muted>
            {homeOnly ? `It shows only this once. ${HOME_ONLY}.` : "It shows only this once."}
          </Muted>
          {made.internet === "failed" ? <Notice>{SWITCH_FAILED}</Notice> : null}
          {cloud ? (
            <>
              <Muted>Save this key before selecting Done. Keep it out of chat.</Muted>
              <CopyField value={made.created.key} label="API key" wraps />
            </>
          ) : (
            <>
              <Muted>{KEY_STEPS[agent]} Keep this key out of chat.</Muted>
              {manual}
            </>
          )}
        </Section>
      )}
    </>
  );
}

const BROWSER_STEPS: Record<Agent, string> = {
  claude: "Run this command in a terminal. In Claude Code, open /mcp, select lar and sign in.",
  codex: "Run this command in a terminal. If your browser doesn’t open, run codex mcp login lar.",
  executor:
    "In Executor Local, choose Add app, then From an MCP server. Paste this URL, add the app and select Connect new account.",
  other:
    "Paste this URL into your client’s HTTP MCP settings and start browser sign-in. If your client doesn’t support OAuth, use an API key below.",
};

const KEY_STEPS: Record<Agent, string> = {
  claude: "Run Add in your terminal, then open Claude Code.",
  codex: "Run Add and Key in your terminal, then launch Codex from that same shell.",
  executor: "Use the URL and Authorization header in an Executor app that accepts a bearer token.",
  other: "Enter the URL and Authorization header in your client’s MCP settings.",
};

function LocalSetup({
  agent,
  coreUrl,
}: {
  readonly agent: Exclude<Agent, "executor">;
  readonly coreUrl: string;
}) {
  const prompt = setupPrompt(agent, coreUrl);
  const client = agent === "other" ? "your coding agent" : AGENT_NAMES[agent].label;

  return (
    <>
      <Muted>
        Paste this into {client}. Open the link it gives you or choose Approve a device in Lar.
        Check the code and permissions before approving.
      </Muted>
      <PromptBox prompt={prompt} />
    </>
  );
}

function CloudSetup({
  internetUrl,
  keyReady,
}: {
  readonly internetUrl: string | null;
  readonly keyReady: boolean;
}) {
  if (internetUrl === null) {
    return (
      <Muted>
        Executor Cloud needs a public MCP address. Ask an admin to configure the guest address and
        turn on Allow agents from the internet in Admin → Guests.
      </Muted>
    );
  }

  if (!keyReady) {
    return <Muted>Check that From the internet is enabled for this key under API keys.</Muted>;
  }

  return (
    <>
      <Muted>
        Paste this into an agent that can manage Executor Cloud apps. Use a new or saved key with
        From the internet enabled. Enter the key only in Executor’s secure form.
      </Muted>
      <PromptBox key={internetUrl} prompt={executorCloudPrompt(internetUrl)} />
    </>
  );
}

function PromptBox({ prompt }: { readonly prompt: string }) {
  return (
    <div className="flex min-w-0 flex-col items-start gap-4 rounded-control border border-hairline bg-bg p-4">
      <output
        aria-label="Setup prompt"
        className="text-body/body wrap-anywhere text-text select-all"
      >
        {prompt}
      </output>
      <CopyButton value={prompt} label="setup prompt" caption="Copy setup prompt" />
    </div>
  );
}

/** One choice of a {@link Choices} row. */
interface Choice<Value extends string> {
  readonly value: Value;
  readonly label: string;
  readonly icon?: LucideIcon;
}

/** A row of buttons, one pressed, as the Jobs filter draws its choices. */
function Choices<Value extends string>({
  label,
  value,
  options,
  onChange,
}: {
  readonly label: string;
  readonly value: Value;
  readonly options: ReadonlyArray<Choice<Value>>;
  readonly onChange: (value: Value) => void;
}) {
  return (
    <fieldset aria-label={label} className="m-0 flex min-w-0 flex-wrap gap-1 border-0 p-0">
      {options.map(({ value: option, label: name, icon: Icon }) => (
        <Button
          key={option}
          variant={option === value ? "raised" : "ghost"}
          size="xs"
          aria-pressed={option === value}
          onClick={() => onChange(option)}
        >
          {Icon === undefined ? null : <Icon strokeWidth={2} aria-hidden />}
          {name}
        </Button>
      ))}
    </fieldset>
  );
}
