import { usePlatform } from "@lar-media/sdk/react";
import { router, useLocalSearchParams } from "expo-router";
import { Trash2 } from "lucide-react-native";

import { ConfirmSheet } from "@/components/settings/confirm-sheet";
import { asLibraryId } from "@/lib/owner";

export default function RemoveLibrary() {
  const params = useLocalSearchParams<{ libraryId: string; name: string }>();
  const libraryId = asLibraryId(params.libraryId);
  const platform = usePlatform();

  return (
    <ConfirmSheet
      title={`Remove ${params.name}?`}
      description="This removes the library and its watch history. Original media stays on your server."
      action="Remove Library"
      icon={Trash2}
      closesItself
      onConfirm={async () => {
        await platform.core.libraries.remove({ libraryId });
        router.dismissTo("/owner/libraries");
      }}
    />
  );
}
