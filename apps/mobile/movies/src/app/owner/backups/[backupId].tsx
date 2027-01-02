import { BackupId } from "@lar-media/contracts/ids";
import { Option, Schema } from "effect";
import { useLocalSearchParams } from "expo-router";
import { RotateCcw } from "lucide-react-native";

import { ConfirmSheet } from "@/components/settings/confirm-sheet";
import { Sheet, useSheetExit } from "@/components/title/sheet";
import { Button } from "@/components/ui/button";
import { useMediaServer } from "@/session/media-server";
import { useSignOut } from "@/session/viewer";

const decodeBackupId = Schema.decodeUnknownOption(BackupId);

function NoSuchBackup() {
  const exit = useSheetExit();

  return (
    <Sheet title="Backup not found" exit={exit}>
      <Button label="Cancel" variant="plain" onPress={exit.close} />
    </Sheet>
  );
}

function ConfirmRestore({ backupId }: { readonly backupId: BackupId }) {
  const media = useMediaServer();
  const signOut = useSignOut();

  return (
    <ConfirmSheet
      title="Restore this backup?"
      description="The library database will be replaced. Everyone will need to sign in again."
      action="Restore Backup"
      icon={RotateCcw}
      closesItself
      onConfirm={async () => {
        await media.run("backups.restore", { backupId });
        await signOut();
      }}
    />
  );
}

export default function RestoreBackup() {
  const params = useLocalSearchParams<{ backupId: string }>();

  return Option.match(decodeBackupId(params.backupId), {
    onNone: () => <NoSuchBackup />,
    onSome: (backupId) => <ConfirmRestore backupId={backupId} />,
  });
}
