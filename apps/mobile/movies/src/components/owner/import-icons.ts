import {
  Bookmark,
  Folder,
  History,
  Library as LibraryIcon,
  Play,
  Users,
} from "lucide-react-native";
import type { LucideIcon } from "lucide-react-native";

import type { CountRow } from "@/lib/migration";

/** The icon for each import summary row, shared by Review and Import Complete. */
export const IMPORT_COUNT_ICONS: Readonly<Record<CountRow["key"], LucideIcon>> = {
  libraries: Folder,
  users: Users,
  watched: History,
  inProgress: Play,
  favorites: Bookmark,
  collections: LibraryIcon,
};
