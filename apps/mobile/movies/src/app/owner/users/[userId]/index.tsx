import {
  ROLE_CHOICES,
  ROLE_LABELS,
  accessLabel,
  canChangeRole,
  canMakeSignInFor,
  canManageLifecycle,
  isChangeable,
  libraryAccess,
  matchesDeleteConfirmation,
  personSave,
  toggledGrant,
} from "@lar-media/mobile-core/accounts";
import type {
  ChangeableGrant,
  GrantedLibrary,
  HouseholdUser,
  LibraryAccess,
  LibraryGrant,
  PageEdit,
  Role,
} from "@lar-media/mobile-core/accounts";
import type { Paged } from "@lar-media/mobile-core/pages";
import {
  useAccountLifecycle,
  useHousehold,
  useLibraryGrants,
  useMemberships,
  useSavePerson,
} from "@lar-media/mobile-core/use-accounts";
import type { Memberships } from "@lar-media/mobile-core/use-accounts";
import { router, useLocalSearchParams } from "expo-router";
import { Folder, QrCode, User as UserIcon } from "lucide-react-native";
import { useState } from "react";
import { View } from "react-native";

import { confirmOverwrite } from "@/components/owner/confirm-overwrite";
import {
  OwnerScreen,
  PagedView,
  SectionHeading,
  Spacer,
  showActions,
} from "@/components/owner/parts";
import { useManagedLibraries } from "@/components/owner/use-libraries";
import { useTask } from "@/components/owner/use-task";
import { Button } from "@/components/ui/button";
import { ListRow } from "@/components/ui/list-row";
import { Text } from "@/components/ui/text";
import { TextField } from "@/components/ui/text-field";
import type { Library } from "@/lib/owner";
import { useMe } from "@/session/me";

type LifecycleConfirm = "suspend" | "reactivate" | "delete" | null;

/** What a person reaches in a library as the core holds it now, or why the page cannot say yet. */
type Saved =
  | { readonly kind: "loading" }
  | { readonly kind: "failed"; readonly retry: () => void }
  | { readonly kind: "known"; readonly access: LibraryAccess };

/** One library on the page, with what the person reaches in it now. */
interface LibraryRow {
  readonly library: Library;
  readonly saved: Saved;
}

const retryOf = <Row,>(list: Paged<Row>): (() => void) | null => {
  if (list.status === "failed") return list.retry;

  return list.status === "ready" && list.next.kind === "failed" ? list.next.retry : null;
};

const savedOf = (
  list: Paged<LibraryGrant> | undefined,
  memberships: Memberships,
  user: HouseholdUser,
): Saved => {
  const retry = list === undefined ? null : retryOf(list);

  if (retry !== null) return { kind: "failed", retry };

  if (memberships.status === "failed") return { kind: "failed", retry: memberships.retry };

  return list?.status === "ready" && list.next.kind === "done" && memberships.status === "ready"
    ? { kind: "known", access: libraryAccess(user.userId, list.rows, memberships.groups) }
    : { kind: "loading" };
};

/** The edit kept for a field: a later change keeps the value the field had at the first one. */
const editFrom = <V,>(earlier: PageEdit<V> | undefined, from: V, to: V): PageEdit<V> => ({
  from: earlier?.from ?? from,
  to,
});

function Person({
  user,
  libraries,
}: {
  readonly user: HouseholdUser;
  readonly libraries: ReadonlyArray<Library>;
}) {
  const me = useMe();
  const save = useSavePerson();
  const lifecycle = useAccountLifecycle();
  const grants = useLibraryGrants(libraries.map((library) => library.libraryId));
  const memberships = useMemberships(user.userId);
  const roleChangeable = canChangeRole(user, me.userId, me.role);
  const lifecycleAllowed = canManageLifecycle(user, me.userId, me.role);
  const showAccountSection = user.userId !== me.userId && user.role !== "owner";
  const suspended = user.status === "suspended";
  // Access follows grants for every role, so an admin may share a library with anyone active
  // except themselves, the owner included.
  const grantsChangeable = user.userId !== me.userId && !suspended;
  // Only what the person changes here, each with the value it had when they changed it: the role
  // and grants on show otherwise follow the core.
  const [roleEdit, setRoleEdit] = useState<PageEdit<Role> | null>(null);
  const [confirm, setConfirm] = useState<LifecycleConfirm>(null);
  const [deleteConfirm, setDeleteConfirm] = useState("");

  const [grantEdits, setGrantEdits] = useState<
    ReadonlyMap<GrantedLibrary, PageEdit<ChangeableGrant>>
  >(new Map());

  const rows = libraries.map((library, at): LibraryRow => ({
    library,
    saved: savedOf(grants[at], memberships, user),
  }));

  const plan = personSave(
    roleChangeable ? roleEdit : null,
    user.role,
    grantsChangeable
      ? rows.flatMap((row) => {
          const edit = grantEdits.get(row.library.libraryId);

          return edit === undefined
            ? []
            : [
                {
                  libraryId: row.library.libraryId,
                  name: row.library.name,
                  edit,
                  live: row.saved.kind === "known" ? row.saved.access.direct : null,
                },
              ];
        })
      : [],
  );

  const changed = plan.role !== null || plan.give.length > 0 || plan.takeAway.length > 0;

  const saving = useTask(async () => {
    if (!(await confirmOverwrite(plan.overtaken))) return;

    await save({ userId: user.userId, role: plan.role, give: plan.give, takeAway: plan.takeAway });
    router.back();
  });

  const suspending = useTask(async () => {
    await lifecycle.suspend(user.userId);
    setConfirm(null);
  });

  const reactivating = useTask(async () => {
    await lifecycle.reactivate(user.userId);
    setConfirm(null);
  });

  const deleting = useTask(async () => {
    await lifecycle.remove(user.userId, deleteConfirm.trim());
    router.back();
  });

  const lifecycleBusy = saving.busy || suspending.busy || reactivating.busy || deleting.busy;
  const lifecycleError = suspending.error ?? reactivating.error ?? deleting.error;
  const deleteMatches = matchesDeleteConfirmation(deleteConfirm, user.username);

  const shownRole = roleChangeable ? (roleEdit?.to ?? user.role) : user.role;

  const chooseRole = () =>
    showActions(
      "Role",
      ROLE_CHOICES.map((choice) => ({
        label: ROLE_LABELS[choice],
        onPress: () => setRoleEdit((earlier) => editFrom(earlier ?? undefined, user.role, choice)),
      })),
    );

  const toggle = (libraryId: GrantedLibrary, live: ChangeableGrant, shown: ChangeableGrant) =>
    setGrantEdits((current) => {
      const next = new Map(current);
      const from = current.get(libraryId)?.from ?? live;

      next.set(libraryId, editFrom(current.get(libraryId), live, toggledGrant(shown, from)));

      return next;
    });

  return (
    <OwnerScreen title={user.username} fallback="/owner/users">
      <ListRow
        icon={UserIcon}
        title="Role"
        detail={
          user.status === "suspended"
            ? `${ROLE_LABELS[shownRole]} · Suspended`
            : ROLE_LABELS[shownRole]
        }
        onPress={roleChangeable ? chooseRole : undefined}
      />
      {canMakeSignInFor(user, me.userId) ? (
        <ListRow
          icon={QrCode}
          title="Sign-In QR Code"
          onPress={() =>
            router.push({
              pathname: "/owner/users/[userId]/sign-in-qr",
              params: { userId: user.userId },
            })
          }
        />
      ) : null}
      {libraries.length === 0 ? null : <SectionHeading>Library Access</SectionHeading>}
      {rows.map((row) => {
        const { libraryId } = row.library;

        if (row.saved.kind === "failed") {
          return (
            <ListRow
              key={libraryId}
              icon={Folder}
              title={row.library.name}
              detail="Couldn’t Load · Try Again"
              chevron={false}
              onPress={row.saved.retry}
            />
          );
        }

        if (row.saved.kind === "loading") {
          return <ListRow key={libraryId} icon={Folder} title={row.library.name} chevron={false} />;
        }

        const { direct, inherited } = row.saved.access;

        if (!isChangeable(direct)) {
          return (
            <ListRow
              key={libraryId}
              icon={Folder}
              title={row.library.name}
              detail={accessLabel(direct, inherited)}
              chevron={false}
            />
          );
        }

        const shown = grantEdits.get(libraryId)?.to ?? direct;

        return (
          <ListRow
            key={libraryId}
            icon={Folder}
            title={row.library.name}
            detail={accessLabel(shown, inherited)}
            chevron={false}
            onPress={grantsChangeable ? () => toggle(libraryId, direct, shown) : undefined}
          />
        );
      })}
      {saving.error === null ? null : (
        <Text variant="meta" tone="danger">
          {saving.error}
        </Text>
      )}
      {roleChangeable || grantsChangeable ? (
        <>
          <Spacer />
          <Button
            label="Save Changes"
            busy={saving.busy}
            disabled={!changed || lifecycleBusy}
            onPress={() => void saving.run()}
          />
        </>
      ) : null}
      {showAccountSection ? (
        <>
          <Spacer />
          <SectionHeading>Account</SectionHeading>
          {!lifecycleAllowed ? (
            <Text tone="muted">
              Only the server owner can demote, suspend, reactivate, or delete an admin.
            </Text>
          ) : (
            <View className="gap-3">
              {confirm === null ? (
                <>
                  {suspended ? (
                    <Button
                      label="Reactivate Account"
                      variant="secondary"
                      disabled={lifecycleBusy}
                      onPress={() => setConfirm("reactivate")}
                    />
                  ) : (
                    <Button
                      label="Suspend Account"
                      variant="secondary"
                      disabled={lifecycleBusy}
                      onPress={() => setConfirm("suspend")}
                    />
                  )}
                  <Button
                    label="Delete Account"
                    variant="destructive"
                    disabled={lifecycleBusy}
                    onPress={() => {
                      setDeleteConfirm("");
                      setConfirm("delete");
                    }}
                  />
                </>
              ) : null}
              {!suspended && confirm === "suspend" ? (
                <View className="gap-3">
                  <Text tone="muted">
                    {`Suspend ${user.username}? Their sessions, API keys, device grants, and share links stop working immediately. Their data stays intact until reactivated.`}
                  </Text>
                  <Button
                    label="Suspend"
                    variant="destructive"
                    busy={suspending.busy}
                    disabled={lifecycleBusy}
                    onPress={() => void suspending.run()}
                  />
                  <Button
                    label="Cancel"
                    variant="secondary"
                    disabled={lifecycleBusy}
                    onPress={() => setConfirm(null)}
                  />
                </View>
              ) : null}
              {suspended && confirm === "reactivate" ? (
                <View className="gap-3">
                  <Text tone="muted">
                    {`Reactivate ${user.username}? They can sign in again with their password. Earlier sessions, API keys, and links stay ended.`}
                  </Text>
                  <Button
                    label="Reactivate"
                    busy={reactivating.busy}
                    disabled={lifecycleBusy}
                    onPress={() => void reactivating.run()}
                  />
                  <Button
                    label="Cancel"
                    variant="secondary"
                    disabled={lifecycleBusy}
                    onPress={() => setConfirm(null)}
                  />
                </View>
              ) : null}
              {confirm === "delete" ? (
                <View className="gap-3">
                  <Text tone="muted">
                    {`Permanently delete ${user.username}? Their account, credentials, sessions, history, settings, downloads metadata, private playlists, private radio stations, and share links are removed. Shared libraries, shared playlists, shared radio stations, other users' data, and original media files stay intact. This cannot be undone.`}
                  </Text>
                  <TextField
                    label={`Type ${user.username} to confirm`}
                    autoCapitalize="none"
                    value={deleteConfirm}
                    onChangeText={setDeleteConfirm}
                  />
                  <Button
                    label="Delete Permanently"
                    variant="destructive"
                    busy={deleting.busy}
                    disabled={lifecycleBusy || !deleteMatches}
                    onPress={() => void deleting.run()}
                  />
                  <Button
                    label="Cancel"
                    variant="secondary"
                    disabled={lifecycleBusy}
                    onPress={() => {
                      setDeleteConfirm("");
                      setConfirm(null);
                    }}
                  />
                </View>
              ) : null}
              {lifecycleError === null ? null : (
                <Text variant="meta" tone="danger">
                  {lifecycleError}
                </Text>
              )}
            </View>
          )}
        </>
      ) : null}
    </OwnerScreen>
  );
}

export default function PersonScreen() {
  const params = useLocalSearchParams<{ userId: string }>();
  const users = useHousehold();
  const libraries = useManagedLibraries();

  const user =
    users.status === "ready" ? users.rows.find((each) => each.userId === params.userId) : undefined;

  if (user !== undefined && libraries.status === "ready" && libraries.next.kind === "done") {
    return <Person key={`${user.userId}:${user.status}`} user={user} libraries={libraries.rows} />;
  }

  const gone = user === undefined && users.status === "ready" && users.next.kind === "done";

  return (
    <OwnerScreen title={user?.username ?? "Person"} fallback="/owner/users">
      {gone ? <Text tone="muted">This account is gone.</Text> : null}
      {user === undefined ? (
        <PagedView list={users}>{() => null}</PagedView>
      ) : (
        <PagedView list={libraries}>{() => null}</PagedView>
      )}
    </OwnerScreen>
  );
}
