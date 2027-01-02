import { Folder } from "lucide-react-native";
import { View } from "react-native";

import { ListRow } from "@/components/ui/list-row";
import { ProgressBar } from "@/components/ui/progress-bar";
import { scanCount } from "@/lib/scans";

import type { ActiveScan } from "./libraries";

/** One row per scanning library, with counts when the core shares them with this person. */
export function ScanStatus({ scans }: { readonly scans: ReadonlyArray<ActiveScan> }) {
  return (
    <View className="gap-4 px-5 regular:px-8 wide:px-12">
      {scans.map(({ library, scan }) => {
        const count = scanCount(scan);
        const title = `Scanning ${library.name}`;

        return (
          <View key={library.libraryId} className="gap-4">
            <ListRow icon={Folder} title={title} detail={count?.label} />
            {count === null ? null : <ProgressBar value={count.fraction} />}
          </View>
        );
      })}
    </View>
  );
}
