import { router } from "expo-router";
import { Folder, Plus } from "lucide-react-native";
import { View } from "react-native";

import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { IconButton } from "@/components/ui/icon-button";
import { Page } from "@/components/ui/page";
import { Row, RowChevron } from "@/components/ui/row";
import { libraryAdminLine } from "@/lib/libraries";

import { useManagedLibraries } from "./data";

const addLibrary = () => router.push("/settings/admin/libraries/new");

export function LibrariesList() {
  const libraries = useManagedLibraries();

  return (
    <Page
      title="Libraries"
      bottom="plain"
      trailing={<IconButton icon={Plus} label="Add library folder" onPress={addLibrary} />}
    >
      {libraries === undefined ? null : libraries.length === 0 ? (
        <EmptyState
          icon={Folder}
          title="No libraries yet"
          body="Add a folder on your server to scan."
          primary={<Button label="Add library folder" onPress={addLibrary} />}
        />
      ) : (
        <>
          {libraries.map((library) => (
            <Row
              key={library.libraryId}
              leading={{ kind: "icon", icon: Folder, tone: "muted" }}
              title={library.name}
              subtitle={libraryAdminLine(library)}
              trailing={<RowChevron />}
              onPress={() =>
                router.push({
                  pathname: "/settings/admin/libraries/[id]",
                  params: { id: library.libraryId },
                })
              }
            />
          ))}
          <View className="pt-6">
            <Button label="Add library folder" icon={Plus} onPress={addLibrary} />
          </View>
        </>
      )}
    </Page>
  );
}
