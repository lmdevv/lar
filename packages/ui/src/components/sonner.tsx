"use client";

import {
  CircleCheckIcon,
  InfoIcon,
  Loader2Icon,
  OctagonXIcon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import { Toaster as Sonner, type ToasterProps } from "sonner";

/**
 * Toasts at the bottom center on the player's frosted glass, dark in both themes, with an accent
 * pill action ("Reload") and a close button last for a toast that stays until dismissed.
 *
 * The toaster keeps Sonner's default light theme: its dark theme paints the close button and the
 * description over these classes.
 */
const Toaster = ({ ...props }: ToasterProps) => (
  <Sonner
    position="bottom-center"
    icons={{
      success: <CircleCheckIcon className="size-4" />,
      info: <InfoIcon className="size-4" />,
      warning: <TriangleAlertIcon className="size-4" />,
      error: <OctagonXIcon className="size-4" />,
      loading: <Loader2Icon className="size-4 animate-spin" />,
      close: <XIcon className="size-3.5" />,
    }}
    toastOptions={{
      unstyled: true,
      classNames: {
        toast:
          "on-media flex w-90 max-w-vw-inset items-center gap-2.5 rounded-card bg-dark-surface-raised/80 py-2.5 pr-3 pl-3.5 font-sans text-body/5 font-medium tracking-tight shadow-toast backdrop-blur-xl backdrop-saturate-180 data-[front=false]:data-[expanded=false]:*:opacity-0",
        icon: "relative flex size-4 shrink-0 items-center",
        content: "flex min-w-0 grow flex-col gap-0.5",
        description: "text-label/label font-regular text-text-muted",
        actionButton:
          "flex h-7 shrink-0 cursor-pointer items-center rounded-pill bg-accent px-3 text-label/label font-semibold text-on-accent transition-colors hover:bg-accent-pressed",
        cancelButton:
          "shrink-0 cursor-pointer text-label/label font-semibold text-text-muted transition-colors hover:text-text",
        closeButton:
          "order-last flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-pill text-text-muted transition-colors hover:text-text",
        success: "[&_[data-icon]]:text-success",
        warning: "[&_[data-icon]]:text-warning",
        error: "[&_[data-icon]]:text-danger",
      },
    }}
    {...props}
  />
);

export { Toaster };
