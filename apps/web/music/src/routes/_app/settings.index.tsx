import { createFileRoute } from "@tanstack/react-router";

import { Redirect } from "@/components/redirect";

export const Route = createFileRoute("/_app/settings/")({ component: SettingsIndex });

function SettingsIndex() {
  return <Redirect href="/settings/account" />;
}
