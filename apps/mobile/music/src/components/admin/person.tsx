import {
  ROLE_LABELS,
  canChangeRole,
  canMakeSignInFor,
  canManageLifecycle,
  matchesDeleteConfirmation,
} from "@lar-media/mobile-core/accounts";
import type { AssignableRole, HouseholdUser } from "@lar-media/mobile-core/accounts";
import { router } from "expo-router";
import { AlertTriangle, Key, Lock, Monitor, QrCode, Users } from "lucide-react-native";
import { useState } from "react";
import { View } from "react-native";

import { Button } from "@/components/ui/button";
import { ChipGroup } from "@/components/ui/chip";
import { EmptyState } from "@/components/ui/empty-state";
import { Field } from "@/components/ui/field";
import { Notice } from "@/components/ui/notice";
import { Page } from "@/components/ui/page";
import { Row, RowChevron } from "@/components/ui/row";
import { SectionHeader } from "@/components/ui/section-header";
import type { UserId } from "@/lib/ids";
import type { Me } from "@/lib/models";
import { useCore } from "@/lib/platform";
import { ROLE_OPTIONS, assignedRole, manageNote, personName } from "@/lib/people";

import { Failure } from "@/components/settings/failure";
import { NavGlyph } from "@/components/settings/nav-glyph";
import { holdSecret } from "@/components/settings/secret-slot";
import { useAction } from "@/components/settings/use-action";

import { usePerson } from "./data";

type LifecycleConfirm = "suspend" | "reactivate" | "delete" | null;

/** One person's page, for an admin or the owner. */
export function PersonPage({ me, id }: { readonly me: Me; readonly id: UserId | null }) {
  const person = usePerson(id);

  if (person === undefined) {
    return (
      <Page title="" bottom="plain">
        {null}
      </Page>
    );
  }

  if (person === null) {
    return (
      <Page title="Person" bottom="plain">
        <EmptyState
          icon={Users}
          title={"Not on this\nserver."}
          body={"They were removed,\nor this link is out of date."}
        />
      </Page>
    );
  }

  return <PersonControls key={`${person.userId}:${person.status}`} me={me} person={person} />;
}

function PersonControls({ me, person }: { readonly me: Me; readonly person: HouseholdUser }) {
  const core = useCore();
  const roleChange = useAction();
  const reset = useAction();
  const lifecycle = useAction();
  const [picked, setPicked] = useState<AssignableRole | null>(null);
  const [confirm, setConfirm] = useState<LifecycleConfirm>(null);
  const [deleteConfirm, setDeleteConfirm] = useState("");
  const name = personName(person);
  const role = picked ?? assignedRole(person.role);
  const note = manageNote(me.userId, person);
  const manageable = canChangeRole(person, me.userId, me.role);
  const lifecycleAllowed = canManageLifecycle(person, me.userId, me.role);
  const showAccountSection = person.userId !== me.userId && person.role !== "owner";
  const suspended = person.status === "suspended";
  const busy = roleChange.pending || reset.pending || lifecycle.pending;
  const deleteMatches = matchesDeleteConfirmation(deleteConfirm, person.username);
  const params = { id: person.userId };

  const pickRole = (next: AssignableRole) => {
    setPicked(next);

    roleChange.run(async () => {
      try {
        await core.accounts.users.setRole({ userId: person.userId, role: next });
      } finally {
        setPicked(null);
      }
    });
  };

  const makeResetLink = () =>
    reset.run(async () => {
      const link = await core.accounts.resetLinks.create({ userId: person.userId });

      holdSecret(link.code);
      router.push({
        pathname: "/settings/admin/people/[id]/reset-link",
        params: { id: person.userId, expiresAt: String(link.expiresAt) },
      });
    });

  const suspendAccount = () =>
    lifecycle.run(async () => {
      await core.accounts.users.suspend({ userId: person.userId });
      setConfirm(null);
    });

  const reactivateAccount = () =>
    lifecycle.run(async () => {
      await core.accounts.users.reactivate({ userId: person.userId });
      setConfirm(null);
    });

  const deleteAccount = () =>
    lifecycle.run(async () => {
      await core.accounts.users.remove({
        userId: person.userId,
        confirmUsername: deleteConfirm.trim(),
      });
      router.back();
    });

  return (
    <Page title={name} bottom="plain" trailing={<NavGlyph icon={Users} />}>
      <Row
        leading={{ kind: "icon", icon: Users, tone: "muted" }}
        title={name}
        subtitle={[
          person.username,
          ROLE_LABELS[person.role],
          ...(suspended ? ["Suspended"] : []),
        ].join(" · ")}
      />
      {note === null ? null : (
        <View className="pt-4">
          <Notice icon={Lock} title={note.title} body={note.body} />
        </View>
      )}
      {!manageable || role === null ? null : (
        <>
          <SectionHeader title="Server role" />
          <ChipGroup
            label="Server role"
            options={ROLE_OPTIONS.map((option) => ({ value: option, label: ROLE_LABELS[option] }))}
            value={role}
            onChange={pickRole}
          />
        </>
      )}
      {note === null ? (
        <Row
          leading={{ kind: "icon", icon: Key, tone: "muted" }}
          title="Create password reset link"
          subtitle={reset.pending ? "Creating link…" : "One-time link · Valid for 24 hours"}
          trailing={<RowChevron />}
          onPress={makeResetLink}
        />
      ) : null}
      {canMakeSignInFor(person, me.userId) ? (
        <Row
          leading={{ kind: "icon", icon: QrCode, tone: "muted" }}
          title="Sign-in QR code"
          subtitle="Signs them in once · Valid for 15 minutes"
          trailing={<RowChevron />}
          onPress={() =>
            router.push({ pathname: "/settings/admin/people/[id]/sign-in-qr", params })
          }
        />
      ) : null}
      {me.role === "owner" && person.role === "admin" && !suspended ? (
        <Row
          leading={{ kind: "icon", icon: Monitor, tone: "muted" }}
          title="Transfer server ownership"
          subtitle="Make this admin the server owner"
          trailing={<RowChevron />}
          onPress={() => router.push({ pathname: "/settings/admin/people/[id]/transfer", params })}
        />
      ) : null}
      {showAccountSection ? (
        <>
          <SectionHeader title="Account" />
          {!lifecycleAllowed ? (
            <Notice
              icon={Lock}
              title="Owner only"
              body="Only the server owner can demote, suspend, reactivate, or delete an admin."
            />
          ) : (
            <View className="gap-3 pt-2">
              {confirm === null ? (
                <>
                  {suspended ? (
                    <Button
                      label="Reactivate account"
                      variant="secondary"
                      disabled={busy}
                      onPress={() => setConfirm("reactivate")}
                    />
                  ) : (
                    <Button
                      label="Suspend account"
                      variant="secondary"
                      disabled={busy}
                      onPress={() => setConfirm("suspend")}
                    />
                  )}
                  <Button
                    label="Delete account"
                    variant="destructive"
                    disabled={busy}
                    onPress={() => {
                      setDeleteConfirm("");
                      setConfirm("delete");
                    }}
                  />
                </>
              ) : null}
              {!suspended && confirm === "suspend" ? (
                <View className="gap-3">
                  <Notice
                    icon={AlertTriangle}
                    title={`Suspend ${person.username}?`}
                    body="Their sessions, API keys, device grants, and share links stop working immediately. Their data stays intact until reactivated."
                  />
                  <Button
                    label="Suspend"
                    pendingLabel="Suspending…"
                    variant="destructive"
                    pending={lifecycle.pending}
                    disabled={busy}
                    onPress={suspendAccount}
                  />
                  <Button
                    label="Cancel"
                    variant="secondary"
                    disabled={busy}
                    onPress={() => setConfirm(null)}
                  />
                </View>
              ) : null}
              {suspended && confirm === "reactivate" ? (
                <View className="gap-3">
                  <Notice
                    icon={Users}
                    title={`Reactivate ${person.username}?`}
                    body="They can sign in again with their password. Earlier sessions, API keys, and links stay ended."
                  />
                  <Button
                    label="Reactivate"
                    pendingLabel="Reactivating…"
                    variant="primary"
                    pending={lifecycle.pending}
                    disabled={busy}
                    onPress={reactivateAccount}
                  />
                  <Button
                    label="Cancel"
                    variant="secondary"
                    disabled={busy}
                    onPress={() => setConfirm(null)}
                  />
                </View>
              ) : null}
              {confirm === "delete" ? (
                <View className="gap-3">
                  <Notice
                    icon={AlertTriangle}
                    title={`Delete ${person.username} permanently?`}
                    body="Their account, credentials, sessions, history, settings, downloads metadata, private playlists, private radio stations, and share links are removed. Shared libraries, shared playlists, shared radio stations, other users' data, and original media files stay intact. This cannot be undone."
                  />
                  <Field
                    label={`Type ${person.username} to confirm`}
                    autoCapitalize="none"
                    autoCorrect={false}
                    value={deleteConfirm}
                    onChangeText={setDeleteConfirm}
                  />
                  <Button
                    label="Delete permanently"
                    pendingLabel="Deleting…"
                    variant="destructive"
                    pending={lifecycle.pending}
                    disabled={busy || !deleteMatches}
                    onPress={deleteAccount}
                  />
                  <Button
                    label="Cancel"
                    variant="secondary"
                    disabled={busy}
                    onPress={() => {
                      setDeleteConfirm("");
                      setConfirm(null);
                    }}
                  />
                </View>
              ) : null}
            </View>
          )}
        </>
      ) : null}
      <Failure message={roleChange.failure ?? reset.failure ?? lifecycle.failure} />
    </Page>
  );
}
