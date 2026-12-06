import { Brand } from "effect";
import { describe, expect, it } from "vitest";

import type { UserId } from "@/session/platform-types";

import { GroupPanelView, GroupsView } from "./groups";
import type { Paged } from "@lar-media/ui/lib/pages";
import { disabledButton, loaded, noop, textOf } from "./testing";
import type { Group, User } from "./types";

const groupId = Brand.nominal<Group["groupId"]>();

const userId = Brand.nominal<UserId>();

const kids: Group = { groupId: groupId("g1"), name: "Kids" };

const sam: User = { userId: userId("u1"), username: "sam", displayName: null, role: "member" };

const kim: User = { userId: userId("u2"), username: "kim", displayName: null, role: "member" };

const groups = (list: Paged<Group>, name = "") => (
  <GroupsView
    groups={list}
    name={name}
    creating={false}
    open={null}
    onName={noop}
    onCreate={noop}
    onToggle={noop}
    renderPanel={(group) => <p>{`panel of ${group.name}`}</p>}
  />
);

const panel = (adding: UserId | "" = "") => (
  <GroupPanelView
    group={kids}
    members={loaded([sam])}
    users={loaded([sam, kim])}
    mode={{ kind: "idle" }}
    adding={adding}
    running={null}
    onMode={noop}
    onAdding={noop}
    onRename={noop}
    onRemove={noop}
    onAdd={noop}
    onDrop={noop}
  />
);

describe("GroupsView", () => {
  it("says when there are no groups, and needs a name to create one", () => {
    expect(textOf(groups(loaded([])))).toContain("No groups yet.");
    expect(disabledButton(groups(loaded([])), "Create")).toBe(true);
    expect(disabledButton(groups(loaded([]), "Family"), "Create")).toBe(false);
  });
});

describe("GroupPanelView", () => {
  it("lists members and offers only people outside the group", () => {
    const text = textOf(panel());

    expect(text).toContain("sam Take out");
    expect(text).toContain("Choose a person kim");
    expect(text).not.toContain("Choose a person sam");
    expect(disabledButton(panel(), "Add")).toBe(true);
    expect(disabledButton(panel(kim.userId), "Add")).toBe(false);
  });
});
