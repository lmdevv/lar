import { Brand } from "effect";
import { describe, expect, it } from "vitest";

import { renderToStaticMarkup } from "react-dom/server";

import { ActivityView, AgentSettingsView, GuestSettingsView, GuestsView } from "./guests";
import type { Paged } from "@lar-media/ui/lib/pages";
import { disabledButton, loaded, noop, textOf } from "./testing";
import type { AgentsStatus, GuestLink, GuestStatus, GuestVisit } from "./types";

const linkId = Brand.nominal<GuestLink["linkId"]>();

const guestId = Brand.nominal<GuestVisit["guestId"]>();

const open: GuestLink = {
  linkId: linkId("s1"),
  madeBy: "ada",
  kind: "session",
  domain: "movies",
  target: null,
  state: "open",
  madeAt: 0,
  expiresAt: 0,
};

const revoked: GuestLink = {
  ...open,
  linkId: linkId("s2"),
  kind: "item",
  domain: "music",
  state: "revoked",
};

const links = (list: Paged<GuestLink>, expanded: GuestLink["linkId"] | null = null) => (
  <GuestsView
    settings={<p>settings part</p>}
    links={list}
    open={expanded}
    revoking={null}
    onToggle={noop}
    onRevoke={noop}
    renderActivity={(id) => <p>{`activity of ${id}`}</p>}
  />
);

const on: GuestStatus = { enabled: true, address: "https://media.example.com", mayShare: true };

const settings = (saved: GuestStatus, enabled: boolean) => (
  <GuestSettingsView
    saved={saved}
    enabled={enabled}
    saving={false}
    onEnabled={noop}
    onSave={noop}
  />
);

/** Whether the view draws its switch disabled. */
const disabledSwitch = (node: Parameters<typeof renderToStaticMarkup>[0]): boolean =>
  /<[^>]*role="switch"[^>]*>/u
    .exec(renderToStaticMarkup(node))?.[0]
    .includes('aria-disabled="true"') ?? false;

describe("GuestsView", () => {
  it("says when nobody has made a link", () => {
    expect(textOf(links(loaded([])))).toContain("Nobody has made a guest link.");
  });

  it("lists each link with its maker, state, and Revoke only while it is open", () => {
    const text = textOf(links(loaded([open, revoked])));

    expect(text).toContain("ada · Movies group session Open");
    expect(text).toContain("ada · Music item Revoked");
    expect(text.match(/Revoke /gu)?.length).toBe(1);
  });

  it("shows the open link's activity", () => {
    expect(textOf(links(loaded([open]), open.linkId))).toContain(
      "Hide activity Revoke activity of s1",
    );
  });

  it("shows an expiry date only for open and expired links", () => {
    expect(textOf(links(loaded([open])))).toContain(" · ends ");
    expect(textOf(links(loaded([{ ...open, state: "expired" }])))).toContain(" · ended ");
    expect(textOf(links(loaded([revoked, { ...open, state: "dead" }])))).not.toMatch(/ · end/u);
  });
});

describe("GuestSettingsView", () => {
  it("shows the install's guest address, and saves only a change of the switch", () => {
    expect(textOf(settings(on, true))).toContain("Guest address https://media.example.com");
    expect(disabledButton(settings(on, true), "Save")).toBe(true);
    expect(disabledButton(settings(on, false), "Save")).toBe(false);
    expect(disabledSwitch(settings(on, true))).toBe(false);
  });

  it("keeps links off without a guest address, and says which setting gives one", () => {
    const unset: GuestStatus = { enabled: false, address: null, mayShare: false };

    expect(textOf(settings(unset, false))).toContain("Set LAR_GUEST_URL to allow guest links.");
    expect(textOf(settings(unset, false))).not.toContain("Guest address");
    expect(disabledSwitch(settings(unset, false))).toBe(true);
  });

  it("warns that turning links off ends every link", () => {
    expect(textOf(settings(on, false))).toContain("Every guest link made so far stops working.");
  });
});

const agents = (saved: AgentsStatus, internet: boolean) => (
  <AgentSettingsView
    saved={saved}
    internet={internet}
    saving={false}
    onInternet={noop}
    onSave={noop}
  />
);

describe("AgentSettingsView", () => {
  const address = "https://media.example.com";

  it("starts off, says only switched keys work and a restore turns it off, and saves only a change of the switch", () => {
    const off: AgentsStatus = { internet: false, address };
    const text = textOf(agents(off, false));

    expect(text).toContain("Allow agents from the internet");
    expect(text).toContain(
      "Only keys switched to the internet work there. A restore turns this off.",
    );
    expect(text).not.toContain(`${address}/mcp`);
    expect(disabledSwitch(agents(off, false))).toBe(false);
    expect(disabledButton(agents(off, false), "Save")).toBe(true);
    expect(disabledButton(agents(off, true), "Save")).toBe(false);
  });

  it("shows the address agents reach once it is on, and warns that turning it off refuses them", () => {
    const allowed: AgentsStatus = { internet: true, address };

    expect(textOf(agents(allowed, true))).toContain(`${address}/mcp Copy`);
    expect(textOf(agents(allowed, false))).toContain(
      "New requests are refused, and every key's switch goes off.",
    );
  });

  it("stays off without a guest address, and says which setting gives one", () => {
    const unset: AgentsStatus = { internet: false, address: null };

    expect(textOf(agents(unset, false))).toContain(
      "Set LAR_GUEST_URL to allow agents from the internet.",
    );
    expect(disabledSwitch(agents(unset, false))).toBe(true);
  });
});

describe("ActivityView", () => {
  it("lists who opened a link, or says nobody has", () => {
    expect(textOf(<ActivityView visits={loaded([])} />)).toContain("Nobody has opened it.");
    expect(
      textOf(
        <ActivityView
          visits={loaded([{ guestId: guestId("g1"), name: "Grandma", openedAt: 0 }])}
        />,
      ),
    ).toContain("Grandma opened");
  });
});
