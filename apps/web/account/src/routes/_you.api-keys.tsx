import { preloadFirstPage } from "@lar-media/ui/lib/pages";
import { createFileRoute } from "@tanstack/react-router";

import { pageArgs } from "@/components/admin/parts";
import { ApiKeysScreen, ApiKeysSkeleton } from "@/screens/people/credentials";

export const Route = createFileRoute("/_you/api-keys")({
  head: () => ({ meta: [{ title: "API keys · Lar" }] }),
  loader: ({ context: { platform } }) => {
    void platform.core.server.agents.status.preload();

    return preloadFirstPage(platform.core.auth.apiKeys.list, pageArgs);
  },
  pendingComponent: ApiKeysSkeleton,
  component: ApiKeysScreen,
});
