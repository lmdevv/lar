import { describeFailure } from "@lar-media/mobile-core/failure";
import { usePages } from "@lar-media/mobile-core/pages";
import { usePlatform } from "@lar-media/sdk/react";
import { titleGuestTarget, useGuestLinkActions } from "@lar-media/sdk/react/guest-links";
import { Redacted } from "effect";
import * as Clipboard from "expo-clipboard";
import { Copy, Minus, Plus, Share as ShareIcon } from "lucide-react-native";
import { useState } from "react";
import { AccessibilityInfo, Share, View } from "react-native";

import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { Text } from "@/components/ui/text";
import type { TitleDetail } from "@lar-media/movies-core/catalog";

import { Sheet } from "./sheet";

const copyLink = async (url: string): Promise<void> => {
  await Clipboard.setStringAsync(url);
};

/** Holds the one-time link for this title so canceling the share sheet can reuse it. */
export function GuestLinkSheet({ title }: { readonly title: TitleDetail }) {
  const target = titleGuestTarget(title.id);
  const [error, setError] = useState<string | null>(null);

  const links = usePlatform().core.guests.links;

  const list = usePages(links.list, (paginationOpts) => ({
    whose: "mine" as const,
    target,
    paginationOpts,
  }));

  const rows = list.status === "ready" ? list.rows : [];

  const form = useGuestLinkActions(target, rows, copyLink, {
    copied: () => AccessibilityInfo.announceForAccessibility("Link copied"),
    failed: (cause) => setError(describeFailure(cause)),
  });

  const days = Number(form.expiry);
  const duration = days === 1 ? "1 day" : `${days} days`;

  if (!form.made) {
    return (
      <Sheet
        title="Guest Link"
        subtitle={`Anyone with the link can watch ${title.name} without an account.`}
        error={error}
      >
        <View className="flex-row items-center gap-3">
          <Text className="flex-1" accessibilityLiveRegion="polite">
            Expires in {duration}
          </Text>
          <IconButton
            icon={Minus}
            label="Remove a day"
            disabled={days <= 1 || form.pending}
            onPress={() => form.setExpiry(String(days - 1))}
          />
          <IconButton
            icon={Plus}
            label="Add a day"
            disabled={days >= 30 || form.pending}
            onPress={() => form.setExpiry(String(days + 1))}
          />
        </View>
        <Button
          label="Create Link"
          busy={form.pending}
          onPress={() => {
            setError(null);
            void form.create();
          }}
        />
      </Sheet>
    );
  }

  if (list.status === "loading") return <Sheet title="Guest Link" loading />;

  if (list.status === "failed") {
    return (
      <Sheet title="Guest Link" error={list.message}>
        <Button label="Try Again" onPress={list.retry} />
      </Sheet>
    );
  }

  const url = form.created;

  if (url === null)
    return <Sheet title="Guest Link" subtitle="This link is no longer available." />;

  return (
    <Sheet
      title="Guest Link Created"
      subtitle={`Share or copy the link before closing. It expires in ${duration}.`}
      error={error}
    >
      <Button
        label="Share Link"
        icon={ShareIcon}
        onPress={() => {
          setError(null);
          void Share.share({ url: Redacted.value(url) }).catch(() =>
            setError("Couldn’t share the link. Try copying it instead."),
          );
        }}
      />
      <Button
        label={form.copied ? "Copied" : "Copy Link"}
        variant="secondary"
        icon={Copy}
        onPress={() => {
          setError(null);
          void form.copy();
        }}
      />
    </Sheet>
  );
}
