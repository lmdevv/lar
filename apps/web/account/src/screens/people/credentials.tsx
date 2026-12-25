import type { PlatformSdk } from "@lar-media/sdk/promise";
import { usePlatform, usePlatformQuery } from "@lar-media/sdk/react";
import { Button } from "@lar-media/ui/components/button";
import { Checkbox } from "@lar-media/ui/components/checkbox";
import { PageHeader } from "@/components/page-header";
import { Skeleton } from "@lar-media/ui/components/skeleton";
import { Switch } from "@lar-media/ui/components/switch";
import { TextField } from "@lar-media/ui/components/text-field";
import { useAllPages, usePages } from "@lar-media/ui/lib/pages";
import type { Paged } from "@lar-media/ui/lib/pages";
import { buttonVariants } from "@lar-media/ui/lib/button-variants";
import { Link } from "@tanstack/react-router";
import { BotIcon, GlobeIcon, PlusIcon, QrCodeIcon } from "lucide-react";
import { useId, useState } from "react";
import type { FormEvent } from "react";
import { toast } from "sonner";

import { useActions } from "@/components/admin/action";
import {
  CopyField,
  ItemRow,
  ListSkeleton,
  Muted,
  Notice,
  OnceLink,
  PagedList,
  Section,
  SelectField,
  formatTime,
  pageArgs,
} from "@/components/admin/parts";
import type { Choice } from "@/components/admin/parts";
import { describeFailure, isFailure } from "@lar-media/ui/lib/failure";
import { secretLink } from "@/session/link-secret";
import { useMe } from "@/session/me";

type Result<Method> = Method extends (...args: never) => Promise<infer A> ? A : never;

type RowOf<Method> =
  Result<Method> extends { readonly page: ReadonlyArray<infer Row> } ? Row : never;

type Auth = PlatformSdk["core"]["auth"];

/** One of the person's signed-in browsers, apps, or devices, as the core lists it. */
export type SessionRow = RowOf<Auth["sessions"]["list"]>;

/** One of the person's API keys, without its secret. */
export type KeyRow = RowOf<Auth["apiKeys"]["list"]>;

/** A scope a key can hold. */
export type KeyScope = KeyRow["scopes"][number];

/** A key just made, with its secret, which shows only this once. */
type CreatedKey = Result<Auth["apiKeys"]["create"]>;

/** What Create key sends. */
export type NewKey = Parameters<Auth["apiKeys"]["create"]>[0];

/**
 * Where a new key's internet switch ended up: `off` when Create key did not ask for it, `on`, or
 * `failed`, which leaves the key working only at home.
 */
type KeySwitch = "off" | "on" | "failed";

/** A key Create key made: what it asked for, the key, whose secret shows only now, and its switch. */
export interface MadeKey {
  readonly request: NewKey;
  readonly created: CreatedKey;
  readonly internet: KeySwitch;
}

/** What a key whose switch failed says beside it. */
/** What a key not switched to the internet says while agents may come from there. */
export const HOME_ONLY = "Works only at home";

export const SWITCH_FAILED = `${HOME_ONLY}: switching it to the internet failed.`;

/**
 * Makes the key, which always starts household-only, then switches it to the internet when
 * `internet` asks. A failed switch leaves the key made, working only at home.
 */
export const makeKey = async (
  keys: Pick<Auth["apiKeys"], "create" | "setInternet">,
  request: NewKey,
  internet: boolean,
): Promise<MadeKey> => {
  const created = await keys.create(request);

  if (!internet) return { request, created, internet: "off" };

  try {
    await keys.setInternet({ keyId: created.keyId, internet: true });

    return { request, created, internet: "on" };
  } catch {
    return { request, created, internet: "failed" };
  }
};

const KIND_LABELS: Readonly<Record<SessionRow["kind"], string>> = {
  password: "Password",
  apiKey: "API key",
  grant: "App on a phone",
  deviceCode: "Device",
  tile: "Shared device",
};

/**
 * What a session is called: the name its device, key, or device sign-in gave, `This browser` for
 * this one, or `Password sign-in` for a browser or app that signed in on no device.
 */
export const sessionName = (session: SessionRow): string => {
  if (session.name !== null) return session.name;

  return session.current ? "This browser" : "Password sign-in";
};

/** Every scope's label, in the order Create key and OAuth approval list them. */
const SCOPE_LABELS: Readonly<Record<KeyScope, string>> = {
  "movies:read": "Browse movies",
  "movies:play": "Play movies",
  "movies:edit": "Edit movies",
  "music:read": "Browse music",
  "music:play": "Play music",
  "music:edit": "Edit music",
  account: "Your account",
  admin: "Admin",
};

const SCOPE_ORDER = Object.keys(SCOPE_LABELS);

/** Returns `scopes` ordered in the standard display order for permission checklists. */
export const orderKeyScopes = (scopes: ReadonlyArray<KeyScope>): ReadonlyArray<KeyScope> =>
  SCOPE_ORDER.filter(isKeyScope).filter((scope) => scopes.includes(scope));

const scopeRank = (scope: KeyScope): number => SCOPE_ORDER.indexOf(scope);

/** A key's scopes as Create key lists them, joined: `Browse movies, Play movies`. */
export const scopeLabels = (scopes: ReadonlyArray<KeyScope>): string =>
  scopes.length === 0
    ? "No scopes"
    : scopes
        .toSorted((left, right) => scopeRank(left) - scopeRank(right))
        .map((scope) => SCOPE_LABELS[scope])
        .join(", ");

/**
 * A session's facts: how it signed in, when, when it ends unless used again, and its scopes, the
 * longest, last, so a narrow row keeps the dates.
 */
export const sessionFacts = (session: SessionRow): string =>
  [
    KIND_LABELS[session.kind],
    `Signed in ${formatTime(session.signedInAt)}`,
    `Expires ${formatTime(session.expiresAt)}`,
    scopeLabels(session.scopes),
  ].join(" · ");

/** What signing a session out does: a key signs in again on its next use. */
export const signOutNote = (session: SessionRow): string =>
  session.kind === "apiKey"
    ? "The key signs in again the next time it is used. Revoke the key to stop it."
    : "It has to sign in again to keep watching.";

/** The start of a key as its secret begins, `mk_ab12cd34…`, which never shows the secret. */
export const keyPrefix = (key: Pick<KeyRow, "keyId">): string => `mk_${key.keyId.slice(0, 8)}…`;

/** When a key last signed in: `Last used …`, `Never used`, or `Expired` once it ran out. */
export const lastUsedLabel = (key: KeyRow, now: number): string => {
  if (key.expiresAt !== null && key.expiresAt <= now) return "Expired";

  return key.lastUsedAt === null ? "Never used" : `Last used ${formatTime(key.lastUsedAt)}`;
};

/** What a key switched to the internet says it is, beside the switch that does it. */
const FROM_THE_INTERNET = "From the internet";

/**
 * A key's facts, the ones a narrow row keeps first: for manual keys, where it works while the admin
 * lets agents in from the internet (`agentsFromInternet`) or the key is switched there, then last
 * use, scopes, creation, and either its OAuth origin or manual key prefix.
 */
export const keyFacts = (key: KeyRow, now: number, agentsFromInternet: boolean): string =>
  [
    ...(key.kind === "oauth"
      ? []
      : key.internet
        ? [FROM_THE_INTERNET]
        : agentsFromInternet
          ? [HOME_ONLY]
          : []),
    lastUsedLabel(key, now),
    scopeLabels(key.scopes),
    `Created ${formatTime(key.createdAt)}`,
    key.kind === "oauth" && key.oauth !== null
      ? `OAuth · ${key.oauth.redirectOrigin}`
      : keyPrefix(key),
  ].join(" · ");

/**
 * Adding a device by a sign-in link to oneself: nothing yet, the link being made, the link with its
 * QR code, or a refusal because this session holds fewer scopes than the person, as one a code
 * signed in.
 */
export type AddDevice =
  | { readonly kind: "idle" }
  | { readonly kind: "making" }
  | { readonly kind: "made"; readonly url: string; readonly expiresAt: number }
  | { readonly kind: "needsPassword" };

const NOT_ADDING: AddDevice = { kind: "idle" };

/**
 * Devices: the person's signed-in browsers, apps, and devices, each signed out from here, and a
 * sign-in link with its QR code that adds another.
 */
export function DevicesScreen() {
  const platform = usePlatform();
  const me = useMe();

  // Every page: API keys' sessions are read and left out, so a page can come back empty.
  const sessions = useAllPages(platform.core.auth.sessions.list, pageArgs);

  const actions = useActions<"end">();
  const [ending, setEnding] = useState<SessionRow["sessionId"] | null>(null);
  const [adding, setAdding] = useState<AddDevice>(NOT_ADDING);

  const add = async (): Promise<void> => {
    setAdding({ kind: "making" });

    try {
      const made = await platform.core.accounts.invites.createSignIn({ userId: me.userId });

      setAdding({
        kind: "made",
        url: secretLink(location.origin, "/invite", made.code),
        expiresAt: made.expiresAt,
      });
    } catch (cause) {
      if (isFailure(cause, "Forbidden")) {
        setAdding({ kind: "needsPassword" });

        return;
      }

      setAdding(NOT_ADDING);
      toast.error(describeFailure(cause));
    }
  };

  return (
    <DevicesView
      sessions={sessions}
      adding={adding}
      onAdd={() => void add()}
      onAddDone={() => setAdding(NOT_ADDING)}
      ending={ending}
      running={actions.running !== null}
      onAsk={setEnding}
      onEnd={(session) => {
        void (async () => {
          const ended = await actions.run(
            "end",
            () => platform.core.auth.sessions.end({ sessionId: session.sessionId }),
            `Signed out ${sessionName(session)}`,
          );

          if (ended !== undefined) setEnding(null);
        })();
      }}
    />
  );
}

/** The devices page while its sessions load. */
export function DevicesSkeleton() {
  return (
    <>
      <PageHeader title="Devices" actions={<Skeleton className="h-8 w-32 rounded-control" />} />
      <ListSkeleton label="Signed-in devices" />
    </>
  );
}

/** Add a device and its sign-in link, then the session list; the one being signed out asks first. */
export function DevicesView({
  sessions,
  adding,
  onAdd,
  onAddDone,
  ending,
  running,
  onAsk,
  onEnd,
}: {
  readonly sessions: Paged<SessionRow>;
  readonly adding: AddDevice;
  readonly onAdd: () => void;
  readonly onAddDone: () => void;
  readonly ending: SessionRow["sessionId"] | null;
  readonly running: boolean;
  readonly onAsk: (sessionId: SessionRow["sessionId"] | null) => void;
  readonly onEnd: (session: SessionRow) => void;
}) {
  return (
    <>
      <PageHeader
        title="Devices"
        actions={
          adding.kind === "made" ? undefined : (
            <Button variant="raised" size="xs" disabled={adding.kind === "making"} onClick={onAdd}>
              <QrCodeIcon strokeWidth={2} aria-hidden />
              Add a device
            </Button>
          )
        }
      />
      {adding.kind === "made" ? (
        <OnceLink
          label="Sign-in link"
          url={adding.url}
          expiresAt={adding.expiresAt}
          onDone={onAddDone}
        />
      ) : null}
      {adding.kind === "needsPassword" ? (
        <Notice>Sign in with your password to add a device.</Notice>
      ) : null}
      <PagedList
        label="Signed-in devices"
        list={sessions}
        empty="Nothing is signed in."
        rowKey={(session) => session.sessionId}
      >
        {(session) => (
          <ItemRow
            title={sessionName(session)}
            facts={sessionFacts(session)}
            actions={
              session.current ? (
                <Muted>Current</Muted>
              ) : ending === session.sessionId ? null : (
                <Button
                  variant="ghost"
                  size="row"
                  disabled={running}
                  aria-label={`Sign out ${sessionName(session)}`}
                  onClick={() => onAsk(session.sessionId)}
                >
                  Sign out
                </Button>
              )
            }
          >
            {ending === session.sessionId ? (
              <Notice
                action={
                  <div className="flex gap-2">
                    <Button variant="ghost" size="xs" onClick={() => onAsk(null)}>
                      Cancel
                    </Button>
                    <Button
                      variant="destructive"
                      size="xs"
                      disabled={running}
                      onClick={() => onEnd(session)}
                    >
                      Sign out
                    </Button>
                  </div>
                }
              >
                {signOutNote(session)}
              </Notice>
            ) : null}
          </ItemRow>
        )}
      </PagedList>
    </>
  );
}

const EXPIRY_CHOICES: ReadonlyArray<Choice<"30" | "90" | "365" | "never">> = [
  { value: "30", label: "30 days" },
  { value: "90", label: "90 days" },
  { value: "365", label: "1 year" },
  { value: "never", label: "Never" },
];

/** How long a new key works: a number of days, or `never`. */
export type Expiry = (typeof EXPIRY_CHOICES)[number]["value"];

/** Number of days for `expiry`, or `undefined` when it never expires. */
export const expiryDays = (expiry: Expiry): number | undefined =>
  expiry === "never" ? undefined : Number(expiry);

/** What a new key holds until the person changes it: browse and play. */
export const DEFAULT_KEY_SCOPES: ReadonlyArray<KeyScope> = ["movies:read", "movies:play"];

/** Whether a session's scope is one a key can hold. */
export const isKeyScope = (scope: string): scope is KeyScope =>
  SCOPE_ORDER.some((known) => known === scope);

/**
 * What Create key sends for its fields: the trimmed name, the chosen scopes among those this session
 * may grant, and the expiry in days unless it never expires. Null while the name is blank or no
 * grantable scope is chosen.
 */
export const keyRequest = ({
  name,
  scopes,
  expiry,
  grantable,
}: {
  readonly name: string;
  readonly scopes: ReadonlyArray<KeyScope>;
  readonly expiry: Expiry;
  readonly grantable: ReadonlyArray<KeyScope>;
}): NewKey | null => {
  const chosen = scopes.filter((scope) => grantable.includes(scope));

  if (name.trim() === "" || chosen.length === 0) return null;

  const named = { name: name.trim(), scopes: chosen };
  const expiresInDays = expiryDays(expiry);

  return expiresInDays === undefined ? named : { ...named, expiresInDays };
};

/**
 * API keys: the person's keys without their secrets, Create key, revoke, and each key's switch for
 * use from the internet while the admin allows agents from there.
 */
export function ApiKeysScreen() {
  const platform = usePlatform();
  const me = useMe();
  const keys = usePages(platform.core.auth.apiKeys.list, pageArgs);
  const agents = usePlatformQuery(platform.core.server.agents.status);
  const actions = useActions<"create" | "revoke" | "internet">();
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<MadeKey | null>(null);
  const [revoking, setRevoking] = useState<KeyRow["keyId"] | null>(null);
  const [now] = useState(Date.now);

  return (
    <ApiKeysView
      keys={keys}
      grantable={me.scopes.filter(isKeyScope)}
      agentsFromInternet={agents.status === "success" && agents.data.internet}
      now={now}
      creating={creating}
      created={created}
      revoking={revoking}
      running={actions.running}
      onCreating={setCreating}
      onCreate={(key, internet) => {
        void (async () => {
          const made = await actions.run("create", () =>
            makeKey(platform.core.auth.apiKeys, key, internet),
          );

          if (made === undefined) return;

          setCreating(false);
          setCreated(made);
        })();
      }}
      onDone={() => setCreated(null)}
      onInternet={(key, internet) =>
        void actions.run(
          "internet",
          () => platform.core.auth.apiKeys.setInternet({ keyId: key.keyId, internet }),
          internet
            ? `${key.name} works from the internet`
            : `${key.name} stopped working from the internet`,
        )
      }
      onAskRevoke={setRevoking}
      onRevoke={(key) => {
        void (async () => {
          const revoked = await actions.run(
            "revoke",
            () => platform.core.auth.apiKeys.revoke({ keyId: key.keyId }),
            `Revoked ${key.name}`,
          );

          if (revoked !== undefined) setRevoking(null);
        })();
      }}
    />
  );
}

/** The API keys page while its keys load: Create key's place, then the list. */
export function ApiKeysSkeleton() {
  return (
    <>
      <PageHeader
        title="API keys"
        actions={
          <>
            <Skeleton className="h-9 w-36 rounded-control" />
            <Skeleton className="h-9 w-28 rounded-control" />
          </>
        }
      />
      <ListSkeleton label="API keys" />
    </>
  );
}

/** The key list, Create key's form, and the secret of a key just made, shown once. */
export function ApiKeysView({
  keys,
  grantable,
  agentsFromInternet,
  now,
  creating,
  created,
  revoking,
  running,
  onCreating,
  onCreate,
  onDone,
  onInternet,
  onAskRevoke,
  onRevoke,
}: {
  readonly keys: Paged<KeyRow>;
  /** The scopes this session holds, the only ones a new key may hold. */
  readonly grantable: ReadonlyArray<KeyScope>;
  /** Whether the admin lets agents in from the internet, which a key's switch needs. */
  readonly agentsFromInternet: boolean;
  readonly now: number;
  readonly creating: boolean;
  readonly created: MadeKey | null;
  readonly revoking: KeyRow["keyId"] | null;
  readonly running: "create" | "revoke" | "internet" | null;
  readonly onCreating: (open: boolean) => void;
  readonly onCreate: (key: NewKey, internet: boolean) => void;
  readonly onDone: () => void;
  readonly onInternet: (key: KeyRow, internet: boolean) => void;
  readonly onAskRevoke: (keyId: KeyRow["keyId"] | null) => void;
  readonly onRevoke: (key: KeyRow) => void;
}) {
  return (
    <>
      <PageHeader
        title="API keys"
        actions={
          <>
            <Link to="/agents" className={buttonVariants({ variant: "ghost", size: "sm" })}>
              <BotIcon strokeWidth={2} aria-hidden />
              Connect an agent
            </Link>
            {creating ? null : (
              <Button size="sm" onClick={() => onCreating(true)}>
                <PlusIcon strokeWidth={2} aria-hidden />
                Create key
              </Button>
            )}
          </>
        }
      />
      {created === null ? null : (
        <Section title="Key created">
          <div className="flex max-w-180 flex-col gap-2">
            <span className="font-sans text-label/label font-medium text-text-muted">
              Your new key
            </span>
            <CopyField value={created.created.key} label="Your new key" />
            <Muted>
              {created.created.expiresAt === null
                ? "It never expires. It shows only this once."
                : `Works until ${formatTime(created.created.expiresAt)}. It shows only this once.`}
            </Muted>
            {created.internet === "failed" ? <Notice>{SWITCH_FAILED}</Notice> : null}
            <div>
              <Button variant="ghost" size="xs" onClick={onDone}>
                Done
              </Button>
            </div>
          </div>
        </Section>
      )}
      {creating ? (
        <CreateKeyForm
          grantable={grantable}
          internetAccess={agentsFromInternet ? "optional" : "hidden"}
          pending={running === "create"}
          onCancel={() => onCreating(false)}
          onCreate={onCreate}
        />
      ) : null}
      <PagedList label="API keys" list={keys} empty="No API keys." rowKey={(key) => key.keyId}>
        {(key) => (
          <ItemRow
            title={key.name}
            facts={keyFacts(key, now, agentsFromInternet)}
            actions={
              revoking === key.keyId ? null : (
                <>
                  {key.kind !== "oauth" && (agentsFromInternet || key.internet) ? (
                    <span className="flex items-center gap-2">
                      <GlobeIcon className="size-4 text-text-muted" strokeWidth={2} aria-hidden />
                      <Switch
                        aria-label={`${key.name} ${FROM_THE_INTERNET.toLowerCase()}`}
                        checked={key.internet}
                        disabled={running !== null}
                        onCheckedChange={(on) => onInternet(key, on)}
                      />
                    </span>
                  ) : null}
                  <Button
                    variant="ghost"
                    size="row"
                    disabled={running !== null}
                    aria-label={`Revoke ${key.name}`}
                    onClick={() => onAskRevoke(key.keyId)}
                  >
                    Revoke
                  </Button>
                </>
              )
            }
          >
            {revoking === key.keyId ? (
              <Notice
                action={
                  <div className="flex gap-2">
                    <Button variant="ghost" size="xs" onClick={() => onAskRevoke(null)}>
                      Cancel
                    </Button>
                    <Button
                      variant="destructive"
                      size="xs"
                      disabled={running !== null}
                      onClick={() => onRevoke(key)}
                    >
                      Revoke
                    </Button>
                  </div>
                }
              >
                {`Anything using ${key.name} stops working and is signed out.`}
              </Notice>
            ) : null}
          </ItemRow>
        )}
      </PagedList>
    </>
  );
}

/** Scope checkboxes and expiry selector shared by Create key and OAuth approval. */
export function PermissionFields({
  legend = "Scopes",
  offered,
  empty,
  scopes,
  expiry,
  disabled = false,
  onScopesChange,
  onExpiryChange,
}: {
  readonly legend?: string;
  readonly offered: ReadonlyArray<KeyScope>;
  /** Notice shown when `offered` is empty. */
  readonly empty?: string;
  readonly scopes: ReadonlyArray<KeyScope>;
  readonly expiry: Expiry;
  readonly disabled?: boolean;
  readonly onScopesChange: (scopes: ReadonlyArray<KeyScope>) => void;
  readonly onExpiryChange: (expiry: Expiry) => void;
}) {
  return (
    <>
      <fieldset className="flex flex-col">
        <legend className="pb-1 font-sans text-label/label font-medium text-text-muted">
          {legend}
        </legend>
        {offered.length === 0 && empty !== undefined ? <Notice>{empty}</Notice> : null}
        {offered.map((scope) => (
          <label key={scope} className="flex h-10 cursor-pointer items-center gap-3">
            <Checkbox
              checked={scopes.includes(scope)}
              disabled={disabled}
              onCheckedChange={(on) =>
                onScopesChange(
                  on
                    ? [...scopes.filter((each) => each !== scope), scope]
                    : scopes.filter((each) => each !== scope),
                )
              }
            />
            <span className="font-sans text-label/label text-text">{SCOPE_LABELS[scope]}</span>
          </label>
        ))}
      </fieldset>
      <SelectField
        label="Expires after"
        value={expiry}
        options={EXPIRY_CHOICES}
        disabled={disabled}
        onChange={onExpiryChange}
      />
    </>
  );
}

/**
 * Create key: a name, the scopes among those this session may grant, how long it works, and, while
 * the admin lets agents in from the internet, whether it works from there too, off by default; the
 * screen makes the key, then switches it ({@link makeKey}). The API keys page opens it with Cancel;
 * Connect an agent keeps it open under the agent's name.
 */
export function CreateKeyForm({
  grantable,
  internetAccess,
  pending,
  defaultName = "",
  onCancel,
  onCreate,
}: {
  readonly grantable: ReadonlyArray<KeyScope>;
  /** A cloud client requires explicit opt-in. The switch stays hidden while access is off. */
  readonly internetAccess: "hidden" | "optional" | "required";
  readonly pending: boolean;
  /** The name the form starts with. */
  readonly defaultName?: string;
  /** Closes the form; without it the form has no Cancel. */
  readonly onCancel?: () => void;
  /** Makes `key`, then switches it to the internet when `internet` is true. */
  readonly onCreate: (key: NewKey, internet: boolean) => void;
}) {
  const internetId = useId();
  const [name, setName] = useState(defaultName);
  const requiresInternet = internetAccess === "required";

  const [scopes, setScopes] = useState<ReadonlyArray<KeyScope>>(
    requiresInternet ? ["movies:read"] : DEFAULT_KEY_SCOPES,
  );

  const [expiry, setExpiry] = useState<Expiry>(requiresInternet ? "30" : "90");
  const [internet, setInternet] = useState(false);
  const offered = orderKeyScopes(grantable);
  const request = keyRequest({ name, scopes, expiry, grantable: offered });
  const ready = request !== null && !pending && (!requiresInternet || internet);

  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();

    if (ready) onCreate(request, internetAccess !== "hidden" && internet);
  };

  return (
    <Section title="Create key">
      <form className="flex max-w-120 flex-col gap-4" onSubmit={submit}>
        <TextField
          label="Name"
          name="key-name"
          autoComplete="off"
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
        <PermissionFields
          offered={offered}
          scopes={scopes}
          expiry={expiry}
          onScopesChange={setScopes}
          onExpiryChange={setExpiry}
        />
        {internetAccess !== "hidden" ? (
          <div className="flex h-10 items-center justify-between gap-4">
            <label
              htmlFor={internetId}
              className="flex items-center gap-3 font-sans text-label/label text-text"
            >
              <GlobeIcon className="size-4 text-text-muted" strokeWidth={2} aria-hidden />
              {FROM_THE_INTERNET}
            </label>
            <Switch id={internetId} checked={internet} onCheckedChange={setInternet} />
          </div>
        ) : null}
        <div className="flex gap-2">
          {onCancel === undefined ? null : (
            <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
              Cancel
            </Button>
          )}
          <Button type="submit" size="sm" disabled={!ready}>
            Create key
          </Button>
        </div>
      </form>
    </Section>
  );
}
