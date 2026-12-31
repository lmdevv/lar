import { usePlatform, usePlatformQuery } from "@lar-media/sdk/react";
import { Image } from "lucide-react-native";

import { QueryFailure } from "@/components/app/query-failure";
import { CalmState } from "@/components/ui/calm-state";
import { Loading } from "@/components/ui/loading";
import { Screen } from "@/components/ui/screen";
import { countOf, photosIn } from "@/lib/counts";

/** How many photos the person's timeline holds, from its months; `No photos yet` for none. */
function Timeline() {
  const platform = usePlatform();
  const months = usePlatformQuery(platform.photos.timeline.months, { shelf: "timeline" });

  if (months.status === "loading") return <Loading />;

  if (months.status === "error") {
    return <QueryFailure title="Couldn’t load your photos" {...months} />;
  }

  const count = photosIn(months.data);

  return count === 0 ? (
    <CalmState icon={Image} title="No photos yet" />
  ) : (
    <CalmState icon={Image} title={countOf(count, "photo", "photos")} />
  );
}

export default function Photos() {
  return (
    <Screen>
      <Timeline />
    </Screen>
  );
}
