import { Brand } from "effect";
import { describe, expect, it } from "vitest";

import { renderToStaticMarkup } from "react-dom/server";

import { GuestSettingsView, GuestsView } from "./guests";
import type { Paged } from "@lar-media/ui/lib/pages";
import { loaded, noop, textOf } from "./testing";
import type { GuestLink, GuestStatus } from "./types";

const linkId = Brand.nominal<GuestLink["linkId"]>();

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

const links = (list: Paged<GuestLink>) => (
  <GuestsView
    settings={<p>settings part</p>}
    links={list}
    open={null}
    revoking={null}
    onToggle={noop}
    onRevoke={noop}
    renderActivity={(id) => <p>{`activity of ${id}`}</p>}
  />
);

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
  it("lists each link with its maker, state, and Revoke only while it is open", () => {
    const text = textOf(links(loaded([open, revoked])));

    expect(text).toContain("ada · Movies group session Open");
    expect(text).toContain("ada · Music item Revoked");
    expect(text.match(/Revoke /gu)?.length).toBe(1);
  });
});

describe("GuestSettingsView", () => {
  it("keeps links off without a guest address, and says which setting gives one", () => {
    const unset: GuestStatus = { enabled: false, address: null, mayShare: false };

    expect(textOf(settings(unset, false))).toContain("Set LAR_GUEST_URL to allow guest links.");
    expect(textOf(settings(unset, false))).not.toContain("Guest address");
    expect(disabledSwitch(settings(unset, false))).toBe(true);
  });
});
