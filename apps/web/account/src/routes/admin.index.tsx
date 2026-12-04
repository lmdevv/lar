import { preloadFirstPage } from "@lar-media/ui/lib/pages";
import { createFileRoute } from "@tanstack/react-router";

import { pageArgs } from "@/components/admin/parts";
import { UsersScreen, UsersSkeleton } from "@/components/admin/users";

export const Route = createFileRoute("/admin/")({
  head: () => ({ meta: [{ title: "Users · Lar" }] }),
  loader: async ({ context: { platform } }) => {
    void preloadFirstPage(platform.core.accounts.invites.list, pageArgs);
    await preloadFirstPage(platform.core.accounts.users.list, pageArgs);
  },
  pendingComponent: UsersSkeleton,
  component: UsersScreen,
});
