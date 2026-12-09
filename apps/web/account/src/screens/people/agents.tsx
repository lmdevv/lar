import { usePlatform } from "@lar-media/sdk/react";
import { Button } from "@lar-media/ui/components/button";
import { THIS_RELEASE } from "@lar-media/ui/lib/server-release";
import { HouseWifiIcon, LaptopIcon } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useState } from "react";

import { useActions } from "@/components/admin/action";
import { CopyField, ItemRow, Muted, OutLink, Section, formatTime } from "@/components/admin/parts";
import { PageHeader } from "@/components/page-header";
import { useMe } from "@/session/me";

import { AGENT_NAMES, AGENT_ORDER, setupLines, skillUrl, waysOf, wayFor } from "./agent-setup";
import type { Agent, SetupValues, Way } from "./agent-setup";
import { CreateKeyForm, isKeyScope, scopeLabels } from "./credentials";
import type { CreatedKey, KeyScope, NewKey } from "./credentials";

/** A key made on the page: what Create key asked for, and the key, whose secret shows only now. */
export interface MadeKey {
  readonly request: NewKey;
  readonly created: CreatedKey;
}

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
  const actions = useActions<"create">();
  const [agent, setAgent] = useState<Agent>("claude");
  const [way, setWay] = useState<Way>("computer");
  const [made, setMade] = useState<MadeKey | null>(null);

  return (
    <ConnectAgentView
      agent={agent}
      way={way}
      values={{ mcpUrl, coreUrl }}
      grantable={me.scopes.filter(isKeyScope)}
      made={made}
      creating={actions.running === "create"}
      release={THIS_RELEASE}
      onAgent={setAgent}
      onWay={setWay}
      onCreate={(request) => {
        void (async () => {
          const created = await actions.run("create", () =>
            platform.core.auth.apiKeys.create(request),
          );

          if (created !== undefined) setMade({ request, created });
        })();
      }}
      onDone={() => setMade(null)}
    />
  );
}

/**
 * The agent and its way, Create key or the key just made when the way needs one, then the setup
 * lines, each with Copy, and the skill when the agent runs the CLI.
 */
export function ConnectAgentView({
  agent,
  way,
  values,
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
  /** The way last picked; Executor shows the network whatever it is. */
  readonly way: Way;
  readonly values: Omit<SetupValues, "key">;
  /** The scopes this session holds, the only ones a new key may hold. */
  readonly grantable: ReadonlyArray<KeyScope>;
  readonly made: MadeKey | null;
  readonly creating: boolean;
  /** The release the skill link points at. */
  readonly release: string;
  readonly onAgent: (agent: Agent) => void;
  readonly onWay: (way: Way) => void;
  readonly onCreate: (key: NewKey) => void;
  readonly onDone: () => void;
}) {
  const shown = wayFor(agent, way);
  const ways = waysOf(agent);
  const lines = setupLines(agent, shown, { ...values, key: made?.created.key ?? null });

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
        {ways.length < 2 ? null : (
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
      {shown === "computer" ? null : made === null ? (
        <CreateKeyForm
          key={agent}
          grantable={grantable}
          pending={creating}
          defaultName={AGENT_NAMES[agent].keyName}
          onCreate={onCreate}
        />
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
          <Muted>It shows only this once.</Muted>
        </Section>
      )}
      <Section title="Set up">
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
        {shown === "computer" ? (
          <div>
            <OutLink href={skillUrl(release)}>Skill</OutLink>
          </div>
        ) : null}
      </Section>
    </>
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
