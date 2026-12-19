import { GuestLinksForm } from "@lar-media/ui/components/guest-links-form";
import type { GuestLinkButtonProps } from "@lar-media/ui/components/guest-links-form";
import type { GuestLinkSelection } from "@lar-media/ui/lib/guest-link-dialog";
import { useMayShareGuests } from "@lar-media/sdk/react/guest-links";
import { useGuestLinkDialog } from "@lar-media/ui/lib/use-guest-links";
import { createContext, useContext, useMemo } from "react";
import type { ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";

const GuestLinksContext = createContext<{
  readonly allowed: boolean;
  readonly show: (selection: GuestLinkSelection) => void;
} | null>(null);

function GuestButton({ tone, ...props }: GuestLinkButtonProps) {
  return <Button variant={tone} {...props} />;
}

/** Reads policy once for the signed-in page and keeps its dialog above transient song rows. */
export function GuestLinksProvider({ children }: { readonly children: ReactNode }) {
  const allowed = useMayShareGuests();
  const { selected, show, close } = useGuestLinkDialog(allowed);
  const value = useMemo(() => ({ allowed, show }), [allowed, show]);

  return (
    <GuestLinksContext value={value}>
      {children}
      {allowed && selected !== null ? (
        <GuestLinksForm target={selected.target} Button={GuestButton} Input={Input}>
          {(form, pending) => (
            <Dialog
              open
              onOpenChange={(open) => {
                if (!open && !pending) close();
              }}
            >
              <DialogContent title={`Share ${selected.name}`}>{form}</DialogContent>
            </Dialog>
          )}
        </GuestLinksForm>
      ) : null}
    </GuestLinksContext>
  );
}

/**
 * Follows the page's gate, which the signed-in layout starts loading with every page; a menu
 * never starts its own policy query, and one opened before the gate answers gains the item then.
 */
export function GuestLinkMenuItem({ target, name }: GuestLinkSelection) {
  const sharing = useContext(GuestLinksContext);

  return sharing !== null && sharing.allowed ? (
    <DropdownMenuItem onClick={() => sharing.show({ target, name })}>Guest link</DropdownMenuItem>
  ) : null;
}
