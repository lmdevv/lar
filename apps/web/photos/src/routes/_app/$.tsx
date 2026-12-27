import { createFileRoute } from "@tanstack/react-router";

import { AppShell } from "@/shell/app-shell";
import { PageNotFound } from "@/shell/states";

/** Any other path, for a signed-in person: the not-found screen inside the shell. */
export const Route = createFileRoute("/_app/$")({
  component: () => (
    <AppShell>
      <PageNotFound />
    </AppShell>
  ),
});
