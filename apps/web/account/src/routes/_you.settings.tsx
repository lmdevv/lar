import type { PlatformSdk } from "@lar-media/sdk/promise";
import { usePlatform, usePlatformQuery } from "@lar-media/sdk/react";
import { Button } from "@lar-media/ui/components/button";
import { Skeleton } from "@lar-media/ui/components/skeleton";
import { FieldError } from "@lar-media/ui/components/text-field";
import { createFileRoute } from "@tanstack/react-router";

import { PageHeader } from "@/components/page-header";
import { Section } from "@/components/admin/parts";
import { describeFailure } from "@lar-media/ui/lib/failure";
import { useAction } from "@/screens/people/action";
import {
  DisplayNameSection,
  NameSection,
  PasswordSection,
  PlaybackSection,
  SharedDevicesSection,
  UnlockCodeSection,
} from "@/screens/people/settings";
import type { SettingsChange } from "@/screens/people/settings";
import { useMe } from "@/session/me";

export const Route = createFileRoute("/_you/settings")({
  head: () => ({ meta: [{ title: "Settings · Lar" }] }),
  loader: async ({ context: { platform } }) => {
    // Playback has a skeleton of its own size, so its settings need not hold the page.
    void platform.core.settings.get.preload();
    await preloadRestrictions(platform);
  },
  pendingComponent: SettingsSkeleton,
  component: SettingsPage,
});

/**
 * Preloads the person's own limits, which decide whether Shared devices shows and what it holds,
 * once the session the gate follows has answered. The gate owns that session query, and its
 * failure screen, so this never asks for it.
 */
const preloadRestrictions = async (platform: PlatformSdk): Promise<void> => {
  const me = platform.core.auth.sessions.current.watch().getSnapshot();

  if (me.status === "success") {
    await platform.core.restrictions.get.preload({ userId: me.data.userId });
  }
};

function FieldSkeleton() {
  return (
    <div className="flex flex-col gap-1.5">
      <Skeleton className="h-4 w-24 rounded-bar" />
      <Skeleton className="h-11 w-full rounded-control" />
    </div>
  );
}

/** The settings page while its settings load: each section's title over its form's place. */
function SettingsSkeleton() {
  return (
    <>
      <PageHeader title="Settings" />
      <Section title="Name">
        <div aria-hidden className="flex max-w-120 flex-col gap-4">
          <FieldSkeleton />
          <Skeleton className="h-9 w-16 rounded-control" />
        </div>
      </Section>
      <Section title="Username">
        <div aria-hidden className="flex max-w-120 flex-col gap-4">
          <FieldSkeleton />
          <Skeleton className="h-9 w-16 rounded-control" />
        </div>
      </Section>
      <Section title="Password">
        <div aria-hidden className="flex max-w-120 flex-col gap-4">
          <FieldSkeleton />
          <FieldSkeleton />
          <Skeleton className="h-4 w-56 max-w-full rounded-bar" />
          <Skeleton className="h-9 w-36 rounded-control" />
        </div>
      </Section>
      <Section title="Unlock code">
        <div aria-hidden className="flex max-w-120 flex-col gap-4">
          <Skeleton className="h-4 w-72 max-w-full rounded-bar" />
          <FieldSkeleton />
          <div className="flex gap-2">
            <Skeleton className="h-9 w-24 rounded-control" />
            <Skeleton className="h-9 w-20 rounded-control" />
          </div>
        </div>
      </Section>
      <Section title="Shared devices">
        <div aria-hidden className="flex max-w-120 flex-col gap-4">
          <Skeleton className="h-4 w-64 max-w-full rounded-bar" />
          <div className="flex gap-2">
            <Skeleton className="h-9 w-24 rounded-control" />
            <Skeleton className="h-9 w-28 rounded-control" />
          </div>
        </div>
      </Section>
      <PlaybackSkeleton />
    </>
  );
}

function PlaybackSkeleton() {
  return (
    <Section title="Playback">
      <div aria-hidden className="flex max-w-180 flex-col gap-6">
        <div className="flex flex-col gap-4">
          <Skeleton className="h-5 w-24 rounded-bar" />
          <div className="grid grid-cols-1 gap-x-6 gap-y-4 sm:grid-cols-2">
            {[0, 1, 2, 3, 4, 5].map((item) => (
              <div key={item} className="flex flex-col gap-1.5">
                <Skeleton className="h-4 w-24 rounded-bar" />
                <Skeleton className="h-9 w-full rounded-control" />
              </div>
            ))}
          </div>
          <div className="flex flex-col divide-y divide-hairline">
            {[0, 1, 2].map((item) => (
              <div key={item} className="flex min-h-11 items-center justify-between gap-4">
                <Skeleton className="h-4 w-32 rounded-bar" />
                <Skeleton className="h-6 w-11 rounded-pill" />
              </div>
            ))}
          </div>
        </div>
        <div className="flex flex-col gap-4">
          <Skeleton className="h-5 w-48 rounded-bar" />
          <div className="flex flex-col divide-y divide-hairline">
            {[0, 1, 2].map((item) => (
              <div key={item} className="flex min-h-11 items-center justify-between gap-4">
                <Skeleton className="h-4 w-36 rounded-bar" />
                <Skeleton className="h-6 w-11 rounded-pill" />
              </div>
            ))}
          </div>
        </div>
      </div>
    </Section>
  );
}

function SettingsPage() {
  const platform = usePlatform();
  const me = useMe();
  const { accounts, devices } = platform.core;

  const naming = useAction(async (displayName: string | null) => {
    await accounts.me.setDisplayName({ displayName });
  });

  const rename = useAction(async (username: string) => {
    await accounts.me.rename({ username });
  });

  const password = useAction(
    async (change: { readonly currentPassword: string; readonly newPassword: string }) => {
      await accounts.me.changePassword(change);
    },
  );

  const code = useAction(async (next: string | null) => {
    await devices.unlockCodes.set({ code: next });
  });

  const listing = useAction(async (listed: boolean) => {
    await devices.tiles.setListed({ userId: me.userId, listed });
  });

  const playback = useAction(async (change: SettingsChange) => {
    await platform.core.settings.set(change);
  });

  const restrictions = usePlatformQuery(platform.core.restrictions.get, { userId: me.userId });
  const settings = usePlatformQuery(platform.core.settings.get);

  return (
    <>
      <PageHeader title="Settings" />
      <DisplayNameSection
        key={me.displayName ?? ""}
        displayName={me.displayName}
        username={me.username}
        status={naming.status}
        onSave={(displayName) => void naming.run(displayName)}
      />
      <NameSection
        key={me.username}
        username={me.username}
        status={rename.status}
        onRename={(username) => void rename.run(username)}
      />
      <PasswordSection status={password.status} onChange={(change) => void password.run(change)} />
      <UnlockCodeSection status={code.status} onSet={(next) => void code.run(next)} />
      {restrictions.status === "success" ? (
        <SharedDevicesSection
          kid={restrictions.data !== null}
          status={listing.status}
          onList={(listed) => void listing.run(listed)}
        />
      ) : null}
      {settings.status === "loading" ? <PlaybackSkeleton /> : null}
      {settings.status === "error" ? (
        <div className="flex flex-col items-start gap-3">
          <FieldError className="pt-0">{describeFailure(settings.error)}</FieldError>
          <Button variant="ghost" size="sm" onClick={settings.retry}>
            Try again
          </Button>
        </div>
      ) : null}
      {settings.status === "success" ? (
        <PlaybackSection
          settings={settings.data}
          status={playback.status}
          onChange={(change) => void playback.run(change)}
        />
      ) : null}
    </>
  );
}
