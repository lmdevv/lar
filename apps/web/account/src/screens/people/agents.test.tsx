import { Brand } from "effect";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { disabledButton, noop, textOf } from "@/components/admin/testing";

import { ConnectAgentView } from "./agents";
import { SWITCH_FAILED } from "./credentials";
import type { KeyRow, MadeKey } from "./credentials";

const keyId = Brand.nominal<KeyRow["keyId"]>();

const SECRET = "mk_k2abcdefgh.s3cr3t-s3cr3t";

const view = (props: Partial<Parameters<typeof ConnectAgentView>[0]> = {}) => (
  <ConnectAgentView
    agent="claude"
    way="computer"
    executorHost="local"
    onExecutorHost={noop}
    values={{ mcpUrl: "http://lar.test/mcp", coreUrl: "http://lar.test/convex" }}
    publicAddress={null}
    madeSwitch={null}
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
  internet: "off",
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
  const cloud = {
    agent: "executor",
    executorHost: "cloud",
    publicAddress: "https://guest.test",
  } as const;

  it("starts Executor on Local, and gives Cloud no setup while agents may not come from the internet", () => {
    const local = renderToStaticMarkup(view({ agent: "executor" }));
    expect(pressed(local)).toEqual(["Executor", "Executor Local"]);

    const disabled = renderToStaticMarkup(view({ ...cloud, publicAddress: null }));
    expect(pressed(disabled)).toEqual(["Executor", "Executor Cloud"]);
    expect(disabled).not.toMatch(/Copy setup prompt|Create key|OAuth|lar\.test/u);
  });

  it("offers a Cloud prompt for an existing key and requires opt-in for a new one", () => {
    const html = renderToStaticMarkup(view(cloud));
    expect(html).toContain("https://guest.test/mcp");
    expect(html).not.toMatch(/lar\.test|mk_|Connect with OAuth|Copy Header/u);
    expect(copyNames(html)).toEqual(["Copy setup prompt"]);
    expect(html).toContain("From the internet");
    expect(disabledButton(view(cloud), "Create key")).toBe(true);
  });

  it("keeps the new key separate from the Cloud prompt and hides the prompt if access stops", () => {
    const props = { ...cloud, made: { ...made, internet: "on" } } as const;
    const html = renderToStaticMarkup(view({ ...props, madeSwitch: true }));
    expect(copyNames(html)).toEqual(["Copy setup prompt", "Copy API key"]);
    expect(html.split(SECRET)).toHaveLength(2);
    expect(html).not.toContain("http://lar.test");

    for (const madeSwitch of [false, null]) {
      const unavailable = renderToStaticMarkup(view({ ...props, madeSwitch }));
      expect(copyNames(unavailable)).toEqual(["Copy API key"]);
      expect(unavailable).not.toContain("guest.test");
    }

    const closed = renderToStaticMarkup(view({ ...props, madeSwitch: true, publicAddress: null }));
    expect(copyNames(closed)).toEqual(["Copy API key"]);
    expect(closed).not.toContain("guest.test");
  });

  it("sets up this computer without a key, and links the skill of this release", () => {
    const text = textOf(view());

    expect(text).not.toContain("Create key");
    expect(text).not.toContain("mk_");
    expect(renderToStaticMarkup(view())).toContain(
      'href="https://github.com/lmdevv/lar/tree/v0.13.0/apps/cli/skills/lar"',
    );
    expect(renderToStaticMarkup(view({ way: "network" }))).not.toContain("skills/lar");
  });

  it("names the network key for the agent, and holds Create key while it is made", () => {
    expect(renderToStaticMarkup(view({ agent: "codex", way: "network" }))).toMatch(
      /<input[^>]*value="Codex"/u,
    );
    expect(disabledButton(view({ way: "network", creating: true }), "Create key")).toBe(true);
  });

  it("puts the key just made into the setup once, in place of the form", () => {
    const text = textOf(view({ agent: "codex", way: "network", made }));

    expect(text).not.toContain("mk_your_key");
    expect(text).not.toContain("Create key");
    expect(text.split(SECRET)).toHaveLength(2);
  });

  it("keeps the key off this computer's setup even while one was just made", () => {
    expect(textOf(view({ agent: "codex", way: "computer", made }))).not.toContain(SECRET);
  });

  it("connects Executor by the URL and the header", () => {
    const executor = textOf(view({ agent: "executor", way: "computer", made }));

    expect(executor).not.toContain("This computer");
    expect(executor).toContain("URL http://lar.test/mcp Copy");
    expect(executor).toContain(`Header Authorization: Bearer ${SECRET} Copy`);
  });

  it("offers the internet switch while agents may come from the internet, and never calls a key switched on home-only", () => {
    const guest = "https://guest.lar.test";
    const switched: MadeKey = { ...made, internet: "on" };

    expect(textOf(view({ agent: "executor" }))).not.toContain("From the internet");
    expect(textOf(view({ agent: "executor", publicAddress: guest }))).toContain(
      "From the internet",
    );

    const executor = textOf(
      view({ agent: "executor", publicAddress: guest, made: switched, madeSwitch: true }),
    );

    expect(executor).not.toContain("Works only at home");
  });

  it("offers the internet URL only while the key's live switch and the setting are on, else says it works only at home", () => {
    const guest = "https://guest.lar.test";
    const switched: MadeKey = { ...made, internet: "on" };

    // Switched when it was made, then switched off in the key list or by the setting going off.
    const off = textOf(
      view({ agent: "executor", publicAddress: guest, made: switched, madeSwitch: false }),
    );

    expect(off).not.toContain("Internet URL");
    expect(off).toContain("Works only at home.");
    expect(off).toContain("URL http://lar.test/mcp Copy");
    expect(
      textOf(view({ agent: "executor", publicAddress: guest, made, madeSwitch: true })),
    ).toContain(`Internet URL ${guest}/mcp Copy`);

    // The setting off: no internet line and no words for it, as the key list.
    const settingOff = textOf(view({ agent: "executor", made: switched, madeSwitch: true }));

    expect(settingOff).not.toContain("Internet URL");
    expect(settingOff).not.toContain("Works only at home");

    // The key list has not answered yet: neither.
    const unknown = textOf(
      view({ agent: "executor", publicAddress: guest, made: switched, madeSwitch: null }),
    );

    expect(unknown).not.toContain("Internet URL");
    expect(unknown).not.toContain("Works only at home");
  });

  it("says a key whose switch failed works only at home, and leaves out the internet URL", () => {
    const guest = "https://guest.lar.test";

    const failed = textOf(
      view({
        agent: "executor",
        publicAddress: guest,
        made: { ...made, internet: "failed" },
        madeSwitch: false,
      }),
    );

    expect(failed).toContain(SWITCH_FAILED);
    expect(failed.split("Works only at home")).toHaveLength(2);
    expect(failed).toContain("URL http://lar.test/mcp Copy");
    expect(failed).not.toContain("Internet URL");
    expect(textOf(view({ agent: "executor", publicAddress: guest, made }))).not.toContain(
      SWITCH_FAILED,
    );
  });
});

describe("the setup lines on a narrow screen", () => {
  it("keep each flag on one line, so `--` never splits", () => {
    const html = renderToStaticMarkup(view());

    expect(html).toContain('<span class="whitespace-nowrap">--scope</span>');
    expect(html).toContain('<span class="whitespace-nowrap">--</span>');
  });
});
