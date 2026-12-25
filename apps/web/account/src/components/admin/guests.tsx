import { usePlatform, usePlatformQuery } from "@lar-media/sdk/react";
import { Button } from "@lar-media/ui/components/button";
import { Skeleton } from "@lar-media/ui/components/skeleton";
import { Switch } from "@lar-media/ui/components/switch";
import { Match } from "effect";
import { GlobeIcon } from "lucide-react";
import { useId, useState } from "react";
import type { ReactNode } from "react";

import { PageHeader } from "@/components/page-header";
import { describeFailure } from "@lar-media/ui/lib/failure";

import { useActions } from "./action";
import { usePages } from "@lar-media/ui/lib/pages";
import type { PageOpts, Paged } from "@lar-media/ui/lib/pages";
import {
  CopyField,
  Failed,
  ItemRow,
  ListSkeleton,
  Muted,
  Notice,
  PagedList,
  Section,
  formatTime,
} from "./parts";
import type { AgentsStatus, GuestLink, GuestStatus, GuestVisit } from "./types";

type LinkId = GuestLink["linkId"];

/** The arguments of each page of everyone's guest links, shared by the screen and its loader. */
export const everyoneLinks = (paginationOpts: PageOpts) => ({
  whose: "everyone" as const,
  paginationOpts,
});

const STATE_LABELS: Readonly<Record<GuestLink["state"], string>> = {
  open: "Open",
  revoked: "Revoked",
  expired: "Expired",
  dead: "Stopped",
};

const KIND_LABELS: Readonly<Record<GuestLink["kind"], string>> = {
  item: "Item",
  session: "Group session",
};

const DOMAIN_LABELS: Readonly<Record<GuestLink["domain"], string>> = {
  movies: "Movies",
  music: "Music",
};

/**
 * Guests: the switches for guest links and for agents from the internet, the guest address both
 * use, and everyone's links with their activity.
 */
export function GuestsScreen() {
  const platform = usePlatform();
  const links = usePages(platform.core.guests.links.list, everyoneLinks);
  const actions = useActions<string>();
  const [open, setOpen] = useState<LinkId | null>(null);

  return (
    <GuestsView
      settings={
        <>
          <SavedGuestSettings />
          <SavedAgentSettings />
        </>
      }
      links={links}
      open={open}
      revoking={actions.running}
      onToggle={(linkId) => setOpen((current) => (current === linkId ? null : linkId))}
      onRevoke={(linkId) =>
        void actions.run(
          linkId,
          () => platform.core.guests.links.revoke({ linkId }),
          "Link revoked",
        )
      }
      renderActivity={(linkId) => <Activity linkId={linkId} />}
    />
  );
}

/** The guests page while its settings and links load. */
export function GuestsSkeleton() {
  return (
    <>
      <PageHeader title="Guests" />
      <GuestSettingsSkeleton />
      <AgentSettingsSkeleton />
      <Section title="Everyone's links">
        <ListSkeleton label="Everyone's links" />
      </Section>
    </>
  );
}

/** The guest-link settings while they load: the switch, the address, and Save. */
function GuestSettingsSkeleton() {
  return (
    <Section title="Guest links">
      <div
        role="status"
        aria-label="Loading guest links"
        className="flex flex-col gap-4 md:max-w-120"
      >
        <div aria-hidden className="flex items-center justify-between gap-4">
          <Skeleton className="h-4 w-32 rounded-bar" />
          <Skeleton className="h-6 w-11 rounded-pill" />
        </div>
        <div aria-hidden className="flex flex-col gap-1.5">
          <Skeleton className="h-4 w-24 rounded-bar" />
          <Skeleton className="h-4 w-56 max-w-full rounded-bar" />
        </div>
        <Skeleton aria-hidden className="h-8 w-16 rounded-control" />
      </div>
    </Section>
  );
}

/** The guests page: settings on top, then every link, each with its activity on demand. */
export function GuestsView({
  settings,
  links,
  open,
  revoking,
  onToggle,
  onRevoke,
  renderActivity,
}: {
  readonly settings: ReactNode;
  readonly links: Paged<GuestLink>;
  readonly open: LinkId | null;
  readonly revoking: string | null;
  readonly onToggle: (linkId: LinkId) => void;
  readonly onRevoke: (linkId: LinkId) => void;
  readonly renderActivity: (linkId: LinkId) => ReactNode;
}) {
  return (
    <>
      <PageHeader title="Guests" />
      {settings}
      <Section title="Everyone's links">
        <PagedList
          label="Everyone's links"
          list={links}
          empty="Nobody has made a guest link."
          rowKey={(link) => link.linkId}
        >
          {(link) => (
            <ItemRow
              title={`${link.madeBy} · ${DOMAIN_LABELS[link.domain]} ${KIND_LABELS[link.kind].toLowerCase()}`}
              facts={`${STATE_LABELS[link.state]} · made ${formatTime(link.madeAt)}${
                link.state === "open" || link.state === "expired"
                  ? ` · ${link.state === "open" ? "ends" : "ended"} ${formatTime(link.expiresAt)}`
                  : ""
              }`}
              actions={
                <>
                  <Button
                    variant="raised"
                    size="row"
                    aria-expanded={open === link.linkId}
                    onClick={() => onToggle(link.linkId)}
                  >
                    {open === link.linkId ? "Hide activity" : "Activity"}
                  </Button>
                  {link.state === "open" ? (
                    <Button
                      variant="ghost"
                      size="row"
                      disabled={revoking !== null}
                      onClick={() => onRevoke(link.linkId)}
                    >
                      Revoke
                    </Button>
                  ) : null}
                </>
              }
            >
              {open === link.linkId ? renderActivity(link.linkId) : null}
            </ItemRow>
          )}
        </PagedList>
      </Section>
    </>
  );
}

/** The guest-link settings form once the saved settings load, or why they didn't. */
function SavedGuestSettings() {
  const platform = usePlatform();
  const status = usePlatformQuery(platform.core.guests.status);

  return Match.value(status).pipe(
    Match.discriminatorsExhaustive("status")({
      loading: () => <GuestSettingsSkeleton />,
      error: ({ error, retry }) => <Failed message={describeFailure(error)} retry={retry} />,
      success: ({ data }) => <GuestSettings key={JSON.stringify(data)} saved={data} />,
    }),
  );
}

function GuestSettings({ saved }: { readonly saved: GuestStatus }) {
  const platform = usePlatform();
  const actions = useActions<"save">();
  const [enabled, setEnabled] = useState(saved.enabled);

  return (
    <GuestSettingsView
      saved={saved}
      enabled={enabled}
      saving={actions.running === "save"}
      onEnabled={setEnabled}
      onSave={() =>
        void actions.run(
          "save",
          () => platform.core.guests.configure({ enabled }),
          enabled ? "Guest links are on" : "Guest links are off",
        )
      }
    />
  );
}

/**
 * Guest links on or off, and the install's guest address their links use, which only its
 * `LAR_GUEST_URL` sets (ADR 0007).
 */
export function GuestSettingsView({
  saved,
  enabled,
  saving,
  onEnabled,
  onSave,
}: {
  readonly saved: GuestStatus;
  readonly enabled: boolean;
  readonly saving: boolean;
  readonly onEnabled: (enabled: boolean) => void;
  readonly onSave: () => void;
}) {
  const switchId = useId();
  const turningOff = saved.enabled && !enabled;

  return (
    <Section title="Guest links">
      <form
        className="flex flex-col gap-4 md:max-w-120"
        onSubmit={(event) => {
          event.preventDefault();
          onSave();
        }}
      >
        <div className="flex items-center justify-between gap-4">
          <label htmlFor={switchId} className="font-sans text-label/label text-text">
            Allow guest links
          </label>
          <Switch
            id={switchId}
            checked={enabled}
            disabled={saved.address === null && !enabled}
            onCheckedChange={onEnabled}
          />
        </div>
        {saved.address === null ? (
          <Muted>Set LAR_GUEST_URL to allow guest links.</Muted>
        ) : (
          <div className="flex flex-col gap-1">
            <span className="font-sans text-label/label text-text-muted">Guest address</span>
            <output className="truncate font-mono text-label/label text-text select-all">
              {saved.address}
            </output>
          </div>
        )}
        {turningOff ? <Notice>Every guest link made so far stops working.</Notice> : null}
        <div>
          <Button type="submit" size="xs" disabled={saving || enabled === saved.enabled}>
            Save
          </Button>
        </div>
      </form>
    </Section>
  );
}

/** The setting for agents from the internet while it loads. */
function AgentSettingsSkeleton() {
  return (
    <Section title="Agents">
      <div role="status" aria-label="Loading agents" className="flex flex-col gap-4 md:max-w-120">
        <div aria-hidden className="flex items-center justify-between gap-4">
          <Skeleton className="h-4 w-48 rounded-bar" />
          <Skeleton className="h-6 w-11 rounded-pill" />
        </div>
        <Skeleton aria-hidden className="h-4 w-64 max-w-full rounded-bar" />
        <Skeleton aria-hidden className="h-8 w-16 rounded-control" />
      </div>
    </Section>
  );
}

/** The setting for agents from the internet once it loads, or why it didn't. */
function SavedAgentSettings() {
  const platform = usePlatform();
  const status = usePlatformQuery(platform.core.server.agents.status);

  return Match.value(status).pipe(
    Match.discriminatorsExhaustive("status")({
      loading: () => <AgentSettingsSkeleton />,
      error: ({ error, retry }) => <Failed message={describeFailure(error)} retry={retry} />,
      success: ({ data }) => <AgentSettings key={JSON.stringify(data)} saved={data} />,
    }),
  );
}

function AgentSettings({ saved }: { readonly saved: AgentsStatus }) {
  const platform = usePlatform();
  const actions = useActions<"save">();
  const [internet, setInternet] = useState(saved.internet);

  return (
    <AgentSettingsView
      saved={saved}
      internet={internet}
      saving={actions.running === "save"}
      onInternet={setInternet}
      onSave={() =>
        void actions.run(
          "save",
          () => platform.core.server.agents.configure({ internet }),
          internet ? "Agents from the internet are on" : "Agents from the internet are off",
        )
      }
    />
  );
}

/**
 * Agents from the internet on or off (ADR 0030): while on, the guest address serves `/mcp` to API
 * keys whose owners switched them to the internet. It needs the guest address, as guest links do.
 */
export function AgentSettingsView({
  saved,
  internet,
  saving,
  onInternet,
  onSave,
}: {
  readonly saved: AgentsStatus;
  readonly internet: boolean;
  readonly saving: boolean;
  readonly onInternet: (internet: boolean) => void;
  readonly onSave: () => void;
}) {
  const switchId = useId();
  const turningOff = saved.internet && !internet;

  return (
    <Section title="Agents">
      <form
        className="flex flex-col gap-4 md:max-w-120"
        onSubmit={(event) => {
          event.preventDefault();
          onSave();
        }}
      >
        <div className="flex items-center justify-between gap-4">
          <label
            htmlFor={switchId}
            className="flex items-center gap-3 font-sans text-label/label text-text"
          >
            <GlobeIcon className="size-4 text-text-muted" strokeWidth={2} aria-hidden />
            Allow agents from the internet
          </label>
          <Switch
            id={switchId}
            checked={internet}
            disabled={saved.address === null && !internet}
            onCheckedChange={onInternet}
          />
        </div>
        {saved.address === null ? (
          <Muted>Set LAR_GUEST_URL to allow agents from the internet.</Muted>
        ) : (
          <>
            <Muted>Only keys switched to the internet work there. A restore turns this off.</Muted>
            {saved.internet ? (
              <CopyField value={`${saved.address}/mcp`} label="MCP address" />
            ) : null}
          </>
        )}
        {turningOff ? (
          <Notice>New requests are refused, and every key's switch goes off.</Notice>
        ) : null}
        <div>
          <Button type="submit" size="xs" disabled={saving || internet === saved.internet}>
            Save
          </Button>
        </div>
      </form>
    </Section>
  );
}

function Activity({ linkId }: { readonly linkId: LinkId }) {
  const platform = usePlatform();

  const visits = usePages(platform.core.guests.links.activity, (paginationOpts) => ({
    linkId,
    paginationOpts,
  }));

  return <ActivityView visits={visits} />;
}

/** Who opened a guest link, with the name they gave and when. */
export function ActivityView({ visits }: { readonly visits: Paged<GuestVisit> }) {
  return (
    <div className="rounded-card border border-hairline bg-surface-raised px-4 py-3">
      <PagedList
        label="Guests who opened it"
        list={visits}
        empty="Nobody has opened it."
        rowKey={(visit) => visit.guestId}
      >
        {(visit) => <ItemRow title={visit.name} facts={`opened ${formatTime(visit.openedAt)}`} />}
      </PagedList>
    </div>
  );
}
