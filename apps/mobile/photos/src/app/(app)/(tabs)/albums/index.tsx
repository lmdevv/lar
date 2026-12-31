import { useAllPages } from "@lar-media/mobile-core/pages";
import { usePlatform } from "@lar-media/sdk/react";
import { Images } from "lucide-react-native";

import { QueryFailure } from "@/components/app/query-failure";
import { CalmState } from "@/components/ui/calm-state";
import { Loading } from "@/components/ui/loading";
import { Screen } from "@/components/ui/screen";
import { countOf } from "@/lib/counts";

/** How many albums the person has or is shared, once all are counted; `No albums yet` for none. */
function AlbumList() {
  const platform = usePlatform();

  const albums = useAllPages(platform.photos.albums.list, (paginationOpts) => ({
    paginationOpts,
  }));

  if (albums.status === "loading") return <Loading />;

  const failed =
    albums.status === "failed" ? albums : albums.next.kind === "failed" ? albums.next : null;

  if (failed !== null) {
    return (
      <QueryFailure title="Couldn’t load your albums" error={failed.failure} retry={failed.retry} />
    );
  }

  if (albums.status !== "ready" || albums.next.kind !== "done") return <Loading />;

  return albums.rows.length === 0 ? (
    <CalmState icon={Images} title="No albums yet" />
  ) : (
    <CalmState icon={Images} title={countOf(albums.rows.length, "album", "albums")} />
  );
}

export default function Albums() {
  return (
    <Screen>
      <AlbumList />
    </Screen>
  );
}
