import type { ReactNode } from "react";

/** The heading and lead at the top of a settings section. */
export function SettingsHeader({
  title,
  lead,
}: {
  readonly title: string;
  readonly lead: ReactNode;
}) {
  return (
    <div className="flex max-w-dialog flex-col gap-1">
      <h2 className="font-sans text-lg/md font-semibold tracking-tight text-text">{title}</h2>
      <p className="font-sans text-base/base text-text-muted">{lead}</p>
    </div>
  );
}
