import { Brand } from "effect";
import { describe, expect, it } from "vitest";

import { renderToStaticMarkup } from "react-dom/server";

import { ActivityView, GuestSettingsView, GuestsView } from "./guests";
import type { Paged } from "@lar-media/ui/lib/pages";
import { disabledButton, loaded, noop, textOf } from "./testing";
import type { GuestLink, GuestStatus, GuestVisit } from "./types";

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

    expect(textOf(settings(unset, false))).toContain("Set MEDIA_GUEST_URL to allow guest links.");
    expect(textOf(settings(unset, false))).not.toContain("Guest address");
    expect(disabledSwitch(settings(unset, false))).toBe(true);
  });

  it("warns that turning links off ends every link", () => {
    expect(textOf(settings(on, false))).toContain("Every guest link made so far stops working.");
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
