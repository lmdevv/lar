import { usePlatform } from "@lar-media/sdk/react";
import { useGuestLinkActions } from "@lar-media/sdk/react/guest-links";
import type { GuestLinkForm, GuestLinkRow, GuestTarget } from "@lar-media/sdk/react/guest-links";
import { useEffect, useState, useSyncExternalStore } from "react";
import { toast } from "sonner";

import { guestLinkDialog } from "@lar-media/ui/lib/guest-link-dialog";
import type { GuestLinkSelection } from "@lar-media/ui/lib/guest-link-dialog";
import { toastFailure } from "@lar-media/ui/lib/failure";
import { usePages } from "@lar-media/ui/lib/pages";
import type { Paged } from "@lar-media/ui/lib/pages";
import { copyText } from "@lar-media/ui/lib/secure-context";

/** A web form with a paginated history of this person's links. */
export interface GuestLinksModel extends GuestLinkForm {
  readonly list: Paged<GuestLinkRow>;
}

/** Holds a new secret only for the mounted dialog; list subscriptions never return it. */
export const useGuestLinks = (target: GuestTarget): GuestLinksModel => {
  const links = usePlatform().core.guests.links;

  const list = usePages(links.list, (paginationOpts) => ({
    whose: "mine" as const,
    target,
    paginationOpts,
  }));

  const rows = list.status === "ready" ? list.rows : [];

  const form = useGuestLinkActions(target, rows, copyText, {
    copied: () => toast.success("Copied link"),
    failed: toastFailure,
  });

  return { ...form, list };
};

interface GuestLinkDialogModel {
  readonly selected: GuestLinkSelection | null;
  readonly show: (selection: GuestLinkSelection) => void;
  readonly close: () => void;
}

/** Keeps one selection above transient entries, and resets it when sharing permission is lost. */
export const useGuestLinkDialog = (allowed: boolean): GuestLinkDialogModel => {
  const [dialog] = useState(guestLinkDialog);
  const selected = useSyncExternalStore(dialog.subscribe, dialog.getSnapshot, dialog.getSnapshot);

  useEffect(() => {
    dialog.setAllowed(allowed);
  }, [dialog, allowed]);

  return { selected, show: dialog.show, close: dialog.close };
};
