import { TransportError } from "@lar-media/sdk/effect";
import { Brand } from "effect";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type { UserId } from "@/session/platform-types";

import type { Paged } from "@lar-media/ui/lib/pages";
import { loaded, noop, textOf } from "./testing";
import { AddSomeoneView, PeopleView, PendingInvitesView, UserPanelView } from "./users";
import type { UserPanelViewProps } from "./users";
import type { Invite, User } from "./types";

const userId = Brand.nominal<UserId>();

const inviteId = Brand.nominal<Invite["inviteId"]>();

const ada: User = {
  userId: userId("u1"),
  username: "ada",
  displayName: null,
  role: "owner",
  status: "active",
  suspendedAt: null,
};

const kid: User = {
  userId: userId("u2"),
  username: "sam",
  displayName: null,
  role: "member",
  status: "active",
  suspendedAt: null,
};

const bo: User = {
  userId: userId("u3"),
  username: "bo",
  displayName: null,
  role: "admin",
  status: "active",
  suspendedAt: null,
};

const suspendedSam: User = {
  userId: userId("u2"),
  username: "sam",
  displayName: null,
  role: "member",
  status: "suspended",
  suspendedAt: 1_700_000_000_000,
};

const guest: User = {
  userId: userId("u4"),
  username: "Visitor",
  displayName: null,
  role: "guest",
  status: "active",
  suspendedAt: null,
};

/** The users list with each person's panel drawn as a line naming them. */
const people = (users: Paged<User>, open: UserId | null = null) =>
  textOf(
    <PeopleView
      users={users}
      selfId={ada.userId}
      open={open}
      onToggle={noop}
      renderPanel={(user) => <p>{`panel of ${user.username}`}</p>}
    />,
  );

/** The add-someone part with an invite made or not, and the account form's fields. */
const addSomeone = (
  made: { url: string; expiresAt: number } | null,
  username = "",
  password = "",
) =>
  renderToStaticMarkup(
    <AddSomeoneView
      invite={{ role: "member", expiry: "7", made }}
      account={{ username, password, role: "member" }}
      running={null}
      onInviteRole={noop}
      onExpiry={noop}
      onInvite={noop}
      onInviteDone={noop}
      onAccount={noop}
      onCreate={noop}
    />,
  );

describe("PeopleView", () => {
  it("shows a loading skeleton, then a failure with Try again", () => {
    expect(
      renderToStaticMarkup(
        <PeopleView
          users={{ status: "loading" }}
          selfId={ada.userId}
          open={null}
          onToggle={noop}
          renderPanel={() => null}
        />,
      ),
    ).toContain('aria-label="Loading People"');
    expect(
      people({
        status: "failed",
        error: new TransportError({ operation: "list", message: "Unavailable", cause: null }),
        message: "Can't reach the server.",
        retry: noop,
      }),
    ).toContain("Can't reach the server. Try again");
  });

  it("lists everyone with their role, marks you, shows suspended status, and offers Manage to all but guests", () => {
    const text = people(loaded([ada, suspendedSam, guest]));

    expect(text).toContain("ada (you) Owner");
    expect(text).toContain("sam Member · Suspended Manage");
    expect(text).toContain("Visitor Guest");
    expect(text).not.toContain("Visitor Guest Manage");
  });

  it("shows Load more while pages remain, and the open person's panel", () => {
    const text = people(loaded([ada, kid], true), kid.userId);

    expect(text).toContain("Load more");
    expect(text).toContain("panel of sam");
    expect(text).not.toContain("panel of ada");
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
    deleteConfirm: "",
    limits: { kind: "ready", saved: null },
    renderLimitsForm: (saved) => (
      <p>{saved === null ? "limits form, none saved" : "limits form, saved"}</p>
    ),
    photos: <p>photos form</p>,
    onConfirm: noop,
    onDeleteConfirm: noop,
    onRole: noop,
    onHandOver: noop,
    onLink: noop,
    onLinkDone: noop,
    onLock: noop,
    onListed: noop,
    onGuests: noop,
    onLifecycle: noop,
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

  it("has the room for photos of anyone, an admin, the owner, and the viewer included", () => {
    for (const user of [kid, bo, ada]) {
      expect(textOf(<UserPanelView {...props} user={user} self={user === ada} />)).toContain(
        "Photos photos form",
      );
    }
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

  it("shows the limits loading and failing", () => {
    expect(textOf(<UserPanelView {...props} limits={{ kind: "loading" }} />)).toContain(
      "Kid limits Loading…",
    );
    expect(
      textOf(
        <UserPanelView
          {...props}
          limits={{ kind: "failed", message: "Forbidden here", retry: noop }}
        />,
      ),
    ).toContain("Forbidden here Try again");
  });

  it("gives the owner Make member on an admin, and hides it from peer admins", () => {
    const ownerView = textOf(
      <UserPanelView {...props} user={bo} viewerIsOwner limits={{ kind: "notMember" }} />,
    );

    expect(ownerView).toContain("Make member");
    expect(ownerView).toContain("Making them a member signs them out everywhere.");
    expect(ownerView).not.toContain("Kid limits");
    expect(ownerView).not.toContain("Allow guest links");

    const peerView = textOf(
      <UserPanelView {...props} user={bo} viewerIsOwner={false} limits={{ kind: "notMember" }} />,
    );

    expect(peerView).not.toContain("Make member");
    expect(peerView).toContain("Only the server owner can demote an admin.");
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

  it("shows a reset link once with Copy and as a QR code", () => {
    const view = (
      <UserPanelView
        {...props}
        link={{ kind: "reset", url: "https://media.test/reset#abc", expiresAt: 0 }}
      />
    );

    const text = textOf(view);

    expect(renderToStaticMarkup(view)).toMatch(
      /<svg role="img" aria-label="Reset link as a QR code"/u,
    );
    expect(text).toContain("Reset link https://media.test/reset#abc Copy");
    expect(text).toContain("It shows only this once.");
    expect(text).not.toContain("Make a reset link");
  });

  it("shows a sign-in link once as a QR code, in place of both buttons", () => {
    const view = (
      <UserPanelView
        {...props}
        link={{ kind: "signIn", url: "https://media.test/invite#mi_abc", expiresAt: 0 }}
      />
    );

    expect(renderToStaticMarkup(view)).toMatch(
      /<svg role="img" aria-label="Sign-in link as a QR code"/u,
    );
    expect(textOf(view)).toContain("Sign-in link https://media.test/invite#mi_abc Copy");
    expect(textOf(view)).not.toContain("Make a sign-in link");
  });

  it("asks before stopping someone's guest links", () => {
    expect(textOf(<UserPanelView {...props} confirm="stopGuests" />)).toContain(
      "sam is signed out, and every guest link they made stops working.",
    );
  });

  it("disables every action while one runs", () => {
    const markup = renderToStaticMarkup(<UserPanelView {...props} running="lock" />);

    expect(markup).toMatch(/<button[^>]*disabled=""[^>]*>Require a tile lock<\/button>/u);
    expect(markup).toMatch(/<button[^>]*disabled=""[^>]*>Make a reset link<\/button>/u);
    expect(markup).toMatch(
      /<button[^>]*disabled=""[^>]*><svg[^>]*>.*?<\/svg>Make a sign-in link<\/button>/u,
    );
  });

  it("offers suspend and delete for a member, and restricts admin lifecycle to the owner", () => {
    const memberPanel = textOf(<UserPanelView {...props} />);

    expect(memberPanel).toContain("Suspend account");
    expect(memberPanel).toContain("Delete account");

    const peerAdmin = textOf(
      <UserPanelView {...props} user={bo} viewerIsOwner={false} limits={{ kind: "notMember" }} />,
    );

    expect(peerAdmin).toContain(
      "Only the server owner can suspend, reactivate, or delete an admin.",
    );
    expect(peerAdmin).not.toContain("Suspend account");
    expect(peerAdmin).not.toContain("Delete account");

    const ownerOnAdmin = textOf(
      <UserPanelView {...props} user={bo} viewerIsOwner limits={{ kind: "notMember" }} />,
    );

    expect(ownerOnAdmin).toContain("Suspend account");
    expect(ownerOnAdmin).toContain("Delete account");
  });

  it("shows reactivate for a suspended member and disables role and sign-in actions", () => {
    const markup = renderToStaticMarkup(<UserPanelView {...props} user={suspendedSam} />);
    const text = textOf(<UserPanelView {...props} user={suspendedSam} />);

    expect(text).toContain("Reactivate account");
    expect(text).not.toContain("Suspend account");
    expect(text).toContain(
      "Reactivate this account before changing role, links, shared-device listing, or guest-link privileges; their data stays intact.",
    );
    expect(text).toContain("Sign-in and reset links are disabled while suspended.");
    expect(markup).toMatch(/<button[^>]*disabled=""[^>]*>Make admin<\/button>/u);
  });

  it("requires typing the exact username before enabling permanent deletion, and hides Account on self and owner", () => {
    const wrong = renderToStaticMarkup(
      <UserPanelView {...props} confirm="delete" deleteConfirm="SAM" />,
    );

    expect(wrong).toContain("Type sam to confirm");
    expect(wrong).toContain("shared radio stations");
    expect(wrong).toContain('autoCapitalize="none"');
    expect(wrong).toMatch(/<button[^>]*disabled=""[^>]*>Delete permanently<\/button>/u);

    const padded = renderToStaticMarkup(
      <UserPanelView {...props} confirm="delete" deleteConfirm="  sam  " />,
    );

    expect(padded).toMatch(/<button[^>]*disabled=""[^>]*>Delete permanently<\/button>/u);

    const exact = renderToStaticMarkup(
      <UserPanelView {...props} confirm="delete" deleteConfirm="sam" />,
    );

    expect(exact).not.toMatch(/<button[^>]*disabled=""[^>]*>Delete permanently<\/button>/u);

    expect(textOf(<UserPanelView {...props} self />)).not.toContain("Suspend account");
    expect(textOf(<UserPanelView {...props} self />)).not.toContain("Delete account");
    expect(
      textOf(<UserPanelView {...props} user={ada} viewerIsOwner limits={{ kind: "notMember" }} />),
    ).not.toContain("Suspend account");
  });

  it("renders suspend/reactivate confirmations only while eligible", () => {
    expect(textOf(<UserPanelView {...props} confirm="suspend" />)).toContain("Suspend sam?");
    expect(
      textOf(<UserPanelView {...props} user={suspendedSam} confirm="suspend" />),
    ).not.toContain("Suspend sam?");
    expect(textOf(<UserPanelView {...props} user={suspendedSam} confirm="reactivate" />)).toContain(
      "Reactivate sam?",
    );
    expect(textOf(<UserPanelView {...props} confirm="reactivate" />)).not.toContain(
      "Reactivate sam?",
    );
    expect(
      textOf(<UserPanelView {...props} user={suspendedSam} confirm="stopGuests" />),
    ).not.toContain("every guest link they made stops working");
  });
});

describe("AddSomeoneView", () => {
  it("offers an invite link and a new account, which needs a name and a password", () => {
    expect(addSomeone(null)).toContain("Create invite link");
    expect(addSomeone(null)).toMatch(/<button[^>]*disabled=""[^>]*>Create account<\/button>/u);
    expect(addSomeone(null, "kim", "a long password")).not.toMatch(
      /disabled=""[^>]*>Create account/u,
    );
  });

  it("shows the invite link once it is made", () => {
    const markup = addSomeone({ url: "https://media.test/invite#xyz", expiresAt: 0 });

    expect(markup).toContain("https://media.test/invite#xyz");
    expect(markup).toMatch(/<svg role="img" aria-label="Invite link as a QR code"/u);
    expect(markup).not.toContain("Create invite link");
  });
});

describe("PendingInvitesView", () => {
  it("says when nothing is open, and lists the invites with Revoke", () => {
    const empty = textOf(
      <PendingInvitesView invites={loaded([])} revoking={null} onRevoke={noop} />,
    );

    expect(empty).toContain("No open invites.");

    const invites: ReadonlyArray<Invite> = [
      { kind: "join", inviteId: inviteId("i1"), role: "admin", invitedBy: "ada", expiresAt: 0 },
      { kind: "signIn", inviteId: inviteId("i2"), username: "bo", invitedBy: "ada", expiresAt: 0 },
    ];

    const text = textOf(
      <PendingInvitesView invites={loaded(invites)} revoking={null} onRevoke={noop} />,
    );

    expect(text).toContain("Admin invite");
    expect(text).toContain("Sign-in for bo");
    expect(text).toContain("by ada");
    expect(text).toContain("Revoke");
  });
});
