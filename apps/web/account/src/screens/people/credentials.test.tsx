import {
  RouterContextProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from "@tanstack/react-router";
import { Brand } from "effect";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { disabledButton, loaded, noop, textOf } from "@/components/admin/testing";

import {
  ApiKeysView,
  DevicesView,
  SWITCH_FAILED,
  keyFacts,
  keyPrefix,
  keyRequest,
  lastUsedLabel,
  makeKey,
  scopeLabels,
  sessionFacts,
  sessionName,
  signOutNote,
} from "./credentials";
import type { KeyRow, MadeKey, SessionRow } from "./credentials";

const sessionId = Brand.nominal<SessionRow["sessionId"]>();

const deviceId = Brand.nominal<NonNullable<SessionRow["device"]>["deviceId"]>();

const keyId = Brand.nominal<KeyRow["keyId"]>();

const NOV_6 = Date.UTC(2026, 10, 6, 21, 30);

const session = (fields: Partial<SessionRow> = {}): SessionRow => ({
  sessionId: sessionId("s1"),
  kind: "password",
  name: null,
  device: null,
  scopes: ["account", "movies:read"],
  signedInAt: NOV_6,
  expiresAt: NOV_6 + 30 * 86_400_000,
  current: false,
  ...fields,
});

const key = (fields: Partial<KeyRow> = {}): KeyRow => ({
  keyId: keyId("jd7abcdefghijk"),
  name: "backup script",
  scopes: ["movies:play", "movies:read"],
  createdAt: NOV_6,
  expiresAt: null,
  lastUsedAt: null,
  internet: false,
  kind: "apiKey",
  oauth: null,
  ...fields,
});

describe("sessionName", () => {
  it("names a session by its device, else this browser or a password sign-in", () => {
    expect(sessionName(session({ name: "Firefox on Linux" }))).toBe("Firefox on Linux");
    expect(sessionName(session({ current: true }))).toBe("This browser");
    expect(sessionName(session())).toBe("Password sign-in");
  });
});

describe("DevicesView", () => {
  const rows = [
    session({ sessionId: sessionId("here"), name: "Firefox on Linux", current: true }),
    session({
      sessionId: sessionId("phone"),
      kind: "grant",
      name: "Aiko's iPhone",
      device: { deviceId: deviceId("d1"), name: "Aiko's iPhone" },
    }),
  ];

  const view = (props: Partial<Parameters<typeof DevicesView>[0]>) => (
    <DevicesView
      sessions={loaded(rows)}
      adding={{ kind: "idle" }}
      onAdd={noop}
      onAddDone={noop}
      ending={null}
      running={false}
      onAsk={noop}
      onEnd={noop}
      {...props}
    />
  );

  it("offers to add a device, and holds the button while its link is made", () => {
    expect(disabledButton(view({}), "Add a device")).toBe(false);
    expect(renderToStaticMarkup(view({ adding: { kind: "making" } }))).toMatch(
      /<button[^>]*disabled=""[^>]*><svg[^>]*>.*?<\/svg>Add a device</u,
    );
  });

  it("shows the new device's sign-in link once, with its QR code", () => {
    const made = view({
      adding: { kind: "made", url: "https://media.test/invite#mi_abc", expiresAt: NOV_6 },
    });

    expect(renderToStaticMarkup(made)).toMatch(/aria-label="Sign-in link as a QR code"/u);
    expect(textOf(made)).toContain("Sign-in link https://media.test/invite#mi_abc Copy");
    expect(textOf(made)).not.toContain("Add a device");
  });

  it("asks a session that holds fewer scopes to sign in with the password", () => {
    expect(textOf(view({ adding: { kind: "needsPassword" } }))).toContain(
      "Sign in with your password to add a device.",
    );
  });

  it("lists each session with how it signed in, and Current for this one", () => {
    const text = textOf(view({}));

    expect(text).toContain("Firefox on Linux");
    expect(text).toContain("Current");
    expect(text).toContain("Aiko's iPhone");
    expect(text).toMatch(
      /App on a phone · Signed in .* · Expires .* · Browse movies, Your account/u,
    );
    expect(text.match(/Sign out/gu)).toHaveLength(1);
  });

  it("asks before signing one out, and holds its buttons while that runs", () => {
    const asking = view({ ending: sessionId("phone"), running: true });

    expect(textOf(asking)).toContain("It has to sign in again to keep watching.");
    expect(disabledButton(asking, "Sign out")).toBe(true);
  });
});

describe("an API key's sign-in on Devices", () => {
  const keyed = session({ kind: "apiKey", name: "Home Assistant", scopes: ["movies:play"] });

  it("is named by its key, says it is an API key and what it holds", () => {
    expect(sessionName(keyed)).toBe("Home Assistant");
    expect(sessionFacts(keyed)).toMatch(/^API key · Signed in .* · Expires .* · Play movies$/u);
  });

  it("warns that the key signs in again on its next use", () => {
    expect(signOutNote(keyed)).toBe(
      "The key signs in again the next time it is used. Revoke the key to stop it.",
    );
    expect(signOutNote(session())).toBe("It has to sign in again to keep watching.");
  });
});

describe("API key facts", () => {
  it("shows the key's start, its scopes in order, and never its secret", () => {
    expect(keyPrefix(key())).toBe("mk_jd7abcde…");
    expect(scopeLabels(["movies:play", "movies:read"])).toBe("Browse movies, Play movies");
    expect(scopeLabels(["photos:edit", "photos:play", "photos:read"])).toBe(
      "View and download photos, Favorite photos, Edit photos",
    );
    expect(scopeLabels([])).toBe("No scopes");
  });

  it("says Never used, when it was last used, or Expired", () => {
    const now = NOV_6 + 86_400_000;

    expect(lastUsedLabel(key(), now)).toBe("Never used");
    expect(lastUsedLabel(key({ lastUsedAt: NOV_6 }), now)).toMatch(/^Last used /u);
    expect(lastUsedLabel(key({ expiresAt: now - 1, lastUsedAt: NOV_6 }), now)).toBe("Expired");
    expect(keyFacts(key(), now, false)).toMatch(
      /^Never used · Browse movies, Play movies · Created .* · mk_jd7abcde…$/u,
    );
  });

  it("says first where a key works while agents may come from the internet, so a narrow row keeps it", () => {
    expect(keyFacts(key({ internet: true }), NOV_6, true)).toMatch(
      /^From the internet · Never used · Browse movies/u,
    );
    expect(keyFacts(key(), NOV_6, true)).toMatch(
      /^Works only at home · Never used · Browse movies/u,
    );
    expect(keyFacts(key(), NOV_6, false)).toMatch(/^Never used · Browse movies/u);
  });
});

const router = createRouter({ routeTree: createRootRoute(), history: createMemoryHistory() });

const keysView = (overrides: Partial<Parameters<typeof ApiKeysView>[0]> = {}) => (
  <RouterContextProvider router={router}>
    <ApiKeysView
      keys={loaded([key()])}
      grantable={["account", "movies:read", "movies:play"]}
      agentsFromInternet={false}
      now={NOV_6}
      creating={false}
      created={null}
      revoking={null}
      running={null}
      onCreating={noop}
      onCreate={noop}
      onDone={noop}
      onInternet={noop}
      onAskRevoke={noop}
      onRevoke={noop}
      {...overrides}
    />
  </RouterContextProvider>
);

/** The switches a view draws, each as its opening tag's attributes. */
const switches = (node: Parameters<typeof renderToStaticMarkup>[0]) =>
  renderToStaticMarkup(node).match(/role="switch"[^>]*/gu) ?? [];

/** Whether a view draws the internet switch of the key named "backup script". */
const rowSwitch = (node: Parameters<typeof renderToStaticMarkup>[0]) =>
  switches(node).some((tag) => tag.includes('aria-label="backup script from the internet"'));

describe("ApiKeysView", () => {
  it("lists the keys with Revoke and offers Create key", () => {
    const text = textOf(keysView());

    expect(text).toContain("backup script");
    expect(text).toContain("Revoke");
    expect(text).toContain("Create key");
  });

  it("links to Connect an agent", () => {
    expect(renderToStaticMarkup(keysView())).toMatch(
      /<a [^>]*href="\/agents"[^>]*>.*?Connect an agent<\/a>/u,
    );
  });

  it("says when there are none", () => {
    expect(textOf(keysView({ keys: loaded([]) }))).toContain("No API keys.");
  });

  it("starts a new key with browse and play, and refuses one with no scope", () => {
    const creating = keysView({ creating: true });

    expect(renderToStaticMarkup(creating).match(/aria-checked="true"/gu)).toHaveLength(2);
    expect(disabledButton(creating, "Create key")).toBe(true);
  });

  it("offers only the scopes this session holds when creating one", () => {
    const text = textOf(keysView({ creating: true }));

    expect(text).toContain("Browse movies");
    expect(text).toContain("Your account");
    expect(text).not.toContain("Admin");
    expect(text).not.toContain("Edit movies");
  });

  it("offers the internet switch, off, only while the admin lets agents in from the internet", () => {
    expect(textOf(keysView({ creating: true }))).not.toContain("From the internet");
    expect(switches(keysView({ creating: true }))).toEqual([]);

    const allowed = keysView({ creating: true, agentsFromInternet: true, keys: loaded([]) });

    expect(textOf(allowed)).toContain("From the internet");
    expect(switches(allowed)).toHaveLength(1);
    expect(switches(allowed)[0]).toContain('aria-checked="false"');
  });

  it("gives each key its internet switch while the admin allows it, or while the key is on", () => {
    expect(rowSwitch(keysView())).toBe(false);
    expect(rowSwitch(keysView({ agentsFromInternet: true }))).toBe(true);
    expect(rowSwitch(keysView({ keys: loaded([key({ internet: true })]) }))).toBe(true);
  });

  it("shows a new key's secret once, and asks before revoking", () => {
    const created: MadeKey = {
      request: { name: "agent", scopes: ["movies:read"] },
      created: { keyId: keyId("k2"), key: "mk_k2.secret", expiresAt: null },
      internet: "off",
    };

    expect(textOf(keysView({ created }))).toContain("It never expires. It shows only this once.");
    expect(textOf(keysView({ created }))).not.toContain(SWITCH_FAILED);
    expect(textOf(keysView({ created: { ...created, internet: "failed" } }))).toContain(
      SWITCH_FAILED,
    );
    expect(textOf(keysView({ revoking: key().keyId }))).toContain(
      "Anything using backup script stops working and is signed out.",
    );
  });
});

describe("keyRequest", () => {
  const fields = {
    name: "  Codex ",
    scopes: ["music:read"],
    expiry: "30",
    grantable: ["music:read", "music:play", "movies:read"],
  } as const;

  it("sends the trimmed name, the chosen scopes, and the expiry in days", () => {
    expect(keyRequest(fields)).toEqual({
      name: "Codex",
      scopes: ["music:read"],
      expiresInDays: 30,
    });
    expect(keyRequest({ ...fields, expiry: "never" })).toEqual({
      name: "Codex",
      scopes: ["music:read"],
    });
  });

  it("drops a scope this session cannot grant, and sends nothing without a name or a scope", () => {
    expect(keyRequest({ ...fields, scopes: ["music:read", "admin"] })?.scopes).toEqual([
      "music:read",
    ]);
    expect(keyRequest({ ...fields, scopes: ["admin"] })).toBeNull();
    expect(keyRequest({ ...fields, name: "  " })).toBeNull();
  });
});

describe("makeKey", () => {
  const request = { name: "Codex", scopes: ["music:read"] } as const;
  const created = { keyId: keyId("k2"), key: "mk_k2.secret", expiresAt: null };

  /** The key API as the core answers it, recording each call; `refuses` fails the switch. */
  const keysApi = (refuses = false) => {
    const calls: Array<string> = [];

    const keys: Parameters<typeof makeKey>[0] = {
      create: async (args) => {
        calls.push(`create ${args.name}`);

        return created;
      },
      setInternet: async ({ keyId: id, internet }) => {
        calls.push(`setInternet ${id} ${String(internet)}`);

        if (refuses) throw new Error("Agents from the internet are off");

        return null;
      },
    };

    return { calls, keys };
  };

  it("makes a household-only key and switches nothing unless asked", async () => {
    const { calls, keys } = keysApi();

    expect(await makeKey(keys, request, false)).toEqual({ request, created, internet: "off" });
    expect(calls).toEqual(["create Codex"]);
  });

  it("makes the key first, then switches it to the internet", async () => {
    const { calls, keys } = keysApi();

    expect(await makeKey(keys, request, true)).toEqual({ request, created, internet: "on" });
    expect(calls).toEqual(["create Codex", "setInternet k2 true"]);
  });

  it("keeps the key, working only at home, when the switch fails", async () => {
    const { calls, keys } = keysApi(true);

    expect(await makeKey(keys, request, true)).toEqual({ request, created, internet: "failed" });
    expect(calls).toEqual(["create Codex", "setInternet k2 true"]);
  });
});

describe("OAuth connections in ApiKeysView", () => {
  it("shows the OAuth callback origin instead of a key prefix and hides the internet switch on every OAuth row while preserving manual keys", () => {
    const oauthKey = key({
      keyId: keyId("oauth1"),
      name: "Executor",
      scopes: ["movies:read"],
      kind: "oauth",
      oauth: { redirectOrigin: "http://127.0.0.1:41234" },
    });

    const oauthWithInternetFlag = key({
      keyId: keyId("oauth2"),
      name: "Executor 2",
      scopes: ["movies:read"],
      internet: true,
      kind: "oauth",
      oauth: { redirectOrigin: "http://127.0.0.1:41235" },
    });

    const manualKey = key({
      keyId: keyId("manual1"),
      name: "backup script",
    });

    expect(keyFacts(oauthKey, NOV_6, true)).not.toContain("Works only at home");
    expect(keyFacts(oauthWithInternetFlag, NOV_6, true)).not.toContain("From the internet");

    const view = keysView({
      keys: loaded([oauthKey, oauthWithInternetFlag, manualKey]),
      agentsFromInternet: true,
    });

    const html = renderToStaticMarkup(view);

    expect(html).toContain("Executor");
    expect(html).toContain("OAuth · http://127.0.0.1:41234");
    expect(html).not.toContain("mk_oauth1");
    expect(html).not.toContain("Executor from the internet");
    expect(html).not.toContain("Executor 2 from the internet");
    expect(html).toContain("Revoke Executor");
    expect(rowSwitch(view)).toBe(true);
    expect(switches(view)).toHaveLength(1);
  });
});
