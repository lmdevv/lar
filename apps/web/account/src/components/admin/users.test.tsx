import { Brand } from "effect";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type { UserId } from "@/session/platform-types";

import type { Paged } from "@lar-media/ui/lib/pages";
import { loaded, noop, textOf } from "./testing";
import { PeopleView, UserPanelView } from "./users";
import type { UserPanelViewProps } from "./users";
import type { User } from "./types";

const userId = Brand.nominal<UserId>();

const ada: User = { userId: userId("u1"), username: "ada", displayName: null, role: "owner" };

const kid: User = { userId: userId("u2"), username: "sam", displayName: null, role: "member" };

const bo: User = { userId: userId("u3"), username: "bo", displayName: null, role: "admin" };

const guest: User = { userId: userId("u4"), username: "Visitor", displayName: null, role: "guest" };

/** The users list with each person's panel drawn as a line naming them. */
const people = (users: Paged<User>) =>
  textOf(
    <PeopleView
      users={users}
      selfId={ada.userId}
      open={null}
      onToggle={noop}
      renderPanel={(user) => <p>{`panel of ${user.username}`}</p>}
    />,
  );

describe("PeopleView", () => {
  it("lists everyone with their role, marks you, and offers Manage to all but guests", () => {
    const text = people(loaded([ada, kid, guest]));

    expect(text).toContain("ada (you) Owner");
    expect(text).toContain("sam Member Manage");
    expect(text).toContain("Visitor Guest");
    expect(text).not.toContain("Visitor Guest Manage");
  });
});

describe("UserPanelView", () => {
  const props: UserPanelViewProps = {
    user: kid,
    self: false,
    viewerIsOwner: false,
    running: null,
    link: null,
    confirm: null,
    limits: { kind: "ready", saved: null },
    renderLimitsForm: (saved) => (
      <p>{saved === null ? "limits form, none saved" : "limits form, saved"}</p>
    ),
    onConfirm: noop,
    onRole: noop,
    onHandOver: noop,
    onLink: noop,
    onLinkDone: noop,
    onLock: noop,
    onListed: noop,
    onGuests: noop,
  };

  it("offers a member every setting, and listing only once they are a kid", () => {
    const adult = textOf(<UserPanelView {...props} />);

    expect(adult).toContain("Make admin");
    expect(adult).toContain("Make a sign-in link Make a reset link");
    expect(adult).toContain("limits form, none saved");
    expect(adult).toContain("Require a tile lock");
    expect(adult).toContain("Allow guest links");
    expect(adult).not.toContain("List on shared devices");

    const restricted = textOf(
      <UserPanelView
        {...props}
        limits={{
          kind: "ready",
          saved: { maxMovieAge: 7, hideUnrated: true, hideExplicitMusic: true, libraries: null },
        }}
      />,
    );

    expect(restricted).toContain("List on shared devices");
    expect(restricted).toContain("Lift their limits before making them an admin or the owner.");
  });

  it("disables Make admin for a kid", () => {
    const markup = renderToStaticMarkup(
      <UserPanelView
        {...props}
        limits={{
          kind: "ready",
          saved: {
            maxMovieAge: null,
            hideUnrated: true,
            hideExplicitMusic: false,
            libraries: null,
          },
        }}
      />,
    );

    expect(markup).toMatch(/<button[^>]*disabled=""[^>]*>Make admin<\/button>/u);
  });

  it("disables every action while one runs", () => {
    const markup = renderToStaticMarkup(<UserPanelView {...props} running="lock" />);

    expect(markup).toMatch(/<button[^>]*disabled=""[^>]*>Require a tile lock<\/button>/u);
    expect(markup).toMatch(/<button[^>]*disabled=""[^>]*>Make a reset link<\/button>/u);
    expect(markup).toMatch(
      /<button[^>]*disabled=""[^>]*><svg[^>]*>.*?<\/svg>Make a sign-in link</u,
    );
  });

  it("gives an admin Make member, and no limits or guest-link part", () => {
    const text = textOf(<UserPanelView {...props} user={bo} limits={{ kind: "notMember" }} />);

    expect(text).toContain("Make member");
    expect(text).toContain("Making them a member signs them out everywhere.");
    expect(text).not.toContain("Kid limits");
    expect(text).not.toContain("Allow guest links");
  });

  it("offers the handover only to the owner, and asks first", () => {
    expect(textOf(<UserPanelView {...props} />)).not.toContain("Hand over ownership");

    const asking = textOf(<UserPanelView {...props} user={bo} viewerIsOwner confirm="handOver" />);

    expect(asking).toContain("bo becomes the owner. You stay an admin. Cancel Hand over");
  });

  it("leaves the owner's role and password alone", () => {
    const text = textOf(<UserPanelView {...props} user={ada} limits={{ kind: "notMember" }} />);

    expect(text).not.toContain("Role");
    expect(text).not.toContain("Make a sign-in link");
    expect(text).not.toContain("Make a reset link");
    expect(text).toContain("Require a tile lock");
  });
});
