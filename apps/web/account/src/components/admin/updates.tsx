import { releaseNotice } from "@lar-media/contracts/release";
import { CircleArrowUpIcon } from "lucide-react";

import { CopyField, OutLink, SwitchRow } from "./parts";
import type { UpdatesStatus } from "./types";

/** The newer release the server found, shown only while the check is on and allowed. */
export const availableOf = (status: UpdatesStatus): string | null =>
  status.server?.available ?? null;

/** A newer Lar release: its notes and upgrade steps, and the pin that moves this install to it. */
export function UpdateNotice({ status }: { readonly status: UpdatesStatus }) {
  const available = availableOf(status);

  if (available === null || status.server === null) return null;

  const notice = releaseNotice(available, status.server.install);

  return (
    <div className="flex min-w-0 flex-col gap-3 md:max-w-120">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <p className="flex items-center gap-2 font-sans text-body/body font-semibold text-text">
          <CircleArrowUpIcon className="size-4.5 text-accent" strokeWidth={1.75} aria-hidden />
          Lar {available} is available
        </p>
        <OutLink href={notice.notesUrl}>Release notes</OutLink>
        <OutLink href={notice.stepsUrl}>Upgrade steps</OutLink>
      </div>
      {notice.pin === null ? null : <CopyField value={notice.pin} label="Pin" wraps />}
    </div>
  );
}

/**
 * The admins' switch for the daily check, saved as it flips. While the server's
 * `LAR_UPDATE_CHECK` is off it stays off and held, saying so.
 */
export function UpdateCheckSwitch({
  status,
  saving,
  onChange,
}: {
  readonly status: UpdatesStatus;
  readonly saving: boolean;
  readonly onChange: (enabled: boolean) => void;
}) {
  const allowed = status.server?.allowed ?? true;

  return (
    <SwitchRow
      label="Check for updates"
      hint={allowed ? undefined : "Off in this server's settings"}
      checked={allowed && status.enabled}
      disabled={saving || !allowed}
      onChange={onChange}
    />
  );
}
