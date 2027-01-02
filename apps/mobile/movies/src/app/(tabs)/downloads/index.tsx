import { router } from "expo-router";

import { DownloadsList } from "@/components/downloads/downloads-list";

const browse = () => router.navigate("/");

export default function Downloads() {
  return <DownloadsList chrome="native" empty={{ label: "Browse Library", onPress: browse }} />;
}
