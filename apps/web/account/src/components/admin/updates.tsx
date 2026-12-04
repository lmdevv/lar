import { UPDATE_COMMANDS, releaseNotesUrl } from "@lar-media/contracts/release";
import { Switch } from "@lar-media/ui/components/switch";
import { ArrowUpRightIcon, CircleArrowUpIcon } from "lucide-react";
import { useId } from "react";

import { CopyField } from "./parts";
import type { UpdatesStatus } from "./types";

/** The newer release the server found, shown only while the check is on and allowed. */
export const availableOf = (status: UpdatesStatus): string | null =>
  status.server?.available ?? null;

/** A newer Lar release: its notes on GitHub and the command that updates this install. */
export function UpdateNotice({ status }: { readonly status: UpdatesStatus }) {
  const available = availableOf(status);

  if (available === null || status.server === null) return null;

  const command = UPDATE_COMMANDS[status.server.install];

  return (
    <div className="flex min-w-0 flex-col gap-3 md:max-w-120">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <p className="flex items-center gap-2 font-sans text-body/body font-semibold text-text">
          <CircleArrowUpIcon className="size-4.5 text-accent" strokeWidth={1.75} aria-hidden />
          Lar {available} is available
        </p>
        <a
          href={releaseNotesUrl(available)}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 font-sans text-label/label font-semibold text-text-muted transition-colors hover:text-text"
        >
          Release notes
          <ArrowUpRightIcon className="size-3.5" strokeWidth={1.75} aria-hidden />
        </a>
      </div>
      {command === null ? null : <CopyField value={command} label="Update command" />}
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
  const switchId = useId();
  const hintId = useId();
  const allowed = status.server?.allowed ?? true;

  return (
    <div className="flex items-center justify-between gap-4 md:max-w-120">
      <div className="flex flex-col gap-0.5">
        <label htmlFor={switchId} className="font-sans text-label/label text-text">
          Check for updates
        </label>
        {allowed ? null : (
          <span id={hintId} className="font-sans text-label/4 text-text-muted">
            Off in this server's settings
          </span>
        )}
      </div>
      <Switch
        id={switchId}
        aria-describedby={allowed ? undefined : hintId}
        checked={allowed && status.enabled}
        disabled={saving || !allowed}
        onCheckedChange={onChange}
      />
    </div>
  );
}
