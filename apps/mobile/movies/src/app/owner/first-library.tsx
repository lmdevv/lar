import { usePlatform } from "@lar-media/sdk/react";
import { router } from "expo-router";
import { useEffect } from "react";

import { LibraryForm } from "@/components/owner/library-form";
import { Button } from "@/components/ui/button";
import { NEW_DRAFT, submission } from "@/lib/library-form";
import { useFirstRun } from "@/session/first-run";
import { useSessionPhase } from "@/session/session-phase";

export default function AddYourFirstLibrary() {
  const platform = usePlatform();
  const firstRun = useFirstRun();
  const phase = useSessionPhase();

  const later = () => {
    if (phase.kind === "setup") firstRun.end();
    else router.back();
  };

  const { start, startedImport } = firstRun;

  useEffect(() => {
    if (start !== "import") return;
    startedImport();
    router.push("/owner/import");
  }, [start, startedImport]);

  return (
    <LibraryForm
      title="Add Your First Library"
      initial={NEW_DRAFT}
      submitLabel="Add & Scan"
      checkButton={false}
      back={false}
      onSubmit={async (draft) => {
        const created = await platform.core.libraries.create({
          ...submission(draft),
          kind: "movies",
        });

        router.push({
          pathname: "/owner/libraries/[libraryId]/scan",
          params: { libraryId: created.libraryId },
        });
      }}
      secondary={<Button label="Set Up Later" variant="secondary" onPress={later} />}
    />
  );
}
