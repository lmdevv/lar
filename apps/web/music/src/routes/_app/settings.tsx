import { Outlet, createFileRoute } from "@tanstack/react-router";

import { PageHeader } from "@/components/library/cards";
import { SettingsNav } from "@/components/settings/settings-nav";

export const Route = createFileRoute("/_app/settings")({ component: SettingsLayout });

function SettingsLayout() {
  return (
    <div className="flex flex-col gap-7 px-6 pt-6 pb-12 md:px-10 md:pt-row lg:px-12">
      <PageHeader title="Settings" />
      <div className="flex flex-col gap-8 md:flex-row md:gap-12">
        <SettingsNav className="shrink-0 md:w-50" />
        <div className="flex min-w-0 grow flex-col gap-6">
          <Outlet />
        </div>
      </div>
    </div>
  );
}
