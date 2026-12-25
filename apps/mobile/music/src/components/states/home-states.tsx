import { router } from "expo-router";
import { Folder, Music, RotateCw } from "lucide-react-native";
import { View } from "react-native";

import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Notice } from "@/components/ui/notice";
import { SectionHeader } from "@/components/ui/section-header";
import { can } from "@/lib/capabilities";
import { countOf } from "@/lib/format";
import { useScanning } from "@/lib/use-libraries";
import { useMaybeMe } from "@/session/me";

function Placeholder({ className }: { readonly className: string }) {
  return <View className={`rounded-lg bg-surface ${className}`} />;
}

function AlbumCardPlaceholder() {
  return (
    <View className="w-ios-168 gap-2">
      <Placeholder className="size-ios-168" />
      <View className="gap-1">
        <Placeholder className="h-4 w-3/4 rounded-sm" />
        <Placeholder className="h-3 w-1/2 rounded-sm" />
      </View>
    </View>
  );
}

/** Two rails' worth of placeholders while Home's first answer is on its way. */
export function HomeSkeleton() {
  return (
    <View accessible accessibilityLabel="Loading your music">
      {[0, 1].map((rail) => (
        <View key={rail} className={rail === 0 ? "pt-4" : "pt-mobile-edge"}>
          <Placeholder className="mb-3 h-ios-28 w-ios-200" />
          <View className="flex-row gap-3 tablet:gap-4">
            <AlbumCardPlaceholder />
            <AlbumCardPlaceholder />
          </View>
        </View>
      ))}
    </View>
  );
}

/** A summary line's placeholder, for Library's totals before they arrive. */
export function LinePlaceholder() {
  return (
    <View accessible accessibilityLabel="Loading" className="py-1">
      <View className="h-3 w-ios-200 rounded-sm bg-surface" />
    </View>
  );
}

/** G02's notice while a library is being read, with the songs found so far; nothing otherwise. */
export function ScanNotice({ tracks }: { readonly tracks: number }) {
  if (useScanning() !== true) return null;

  return (
    <Notice
      icon={RotateCw}
      title="Reading your collection"
      body={`${countOf(tracks, "song")} found · The scan continues in the background.`}
      className="mb-1"
    />
  );
}

/**
 * G02's placeholders under the rails while a scan is still adding music; admins can follow the
 * scan in Jobs. Nothing otherwise.
 */
export function MoreOnTheWay() {
  const scanning = useScanning();
  const me = useMaybeMe();

  if (scanning !== true) return null;

  return (
    <View>
      <SectionHeader
        title="More on the way"
        action={
          me !== null && can(me, "admin")
            ? { kind: "chevron", onPress: () => router.push("/settings/admin/jobs") }
            : undefined
        }
      />
      <View className="flex-row gap-3 tablet:gap-4">
        <AlbumCardPlaceholder />
        <AlbumCardPlaceholder />
      </View>
    </View>
  );
}

/**
 * Home with nothing to play: G02 while the first songs are still being found, else G01. Admins
 * can add a folder; anyone else hears music once a library is shared with them.
 */
export function EmptyHome() {
  const scanning = useScanning();
  const me = useMaybeMe();

  if (scanning === undefined || me === null) return <HomeSkeleton />;

  if (scanning) {
    return (
      <>
        <ScanNotice tracks={0} />
        <MoreOnTheWay />
      </>
    );
  }

  if (!can(me, "admin")) {
    return (
      <EmptyState
        icon={Music}
        title={"Nothing to play\nyet."}
        body={"Music shows up here once an\nadmin shares a library with you."}
      />
    );
  }

  return (
    <EmptyState
      icon={Folder}
      title="No music yet"
      body="Add a folder on your server to scan."
      primary={
        <Button
          label="Add library folder"
          onPress={() => router.push("/settings/admin/libraries/new")}
        />
      }
    />
  );
}
