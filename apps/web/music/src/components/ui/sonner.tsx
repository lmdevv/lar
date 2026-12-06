import { Toaster as Sonner } from "sonner";

/**
 * Toasts above the player bar on frosted glass, dark in both themes, with an accent pill action
 * ("Reload") and a close button last for a toast that stays until dismissed.
 *
 * The toaster keeps Sonner's default light theme: its dark theme paints the close button and the
 * description over these classes.
 */
export function Toaster() {
  return (
    <Sonner
      position="bottom-center"
      offset={112}
      mobileOffset={{ bottom: 168 }}
      toastOptions={{
        unstyled: true,
        classNames: {
          toast:
            "flex w-90 max-w-vw-inset items-center gap-2.5 rounded-lg bg-dark-surface-raised/80 py-2.5 pr-3 pl-3.5 font-sans text-base/sm font-medium text-dark-text shadow-toast backdrop-blur-xl backdrop-saturate-180 data-[front=false]:data-[expanded=false]:*:opacity-0",
          icon: "relative flex size-4 shrink-0 items-center [&_svg]:size-4",
          content: "flex min-w-0 grow flex-col gap-0.5",
          description: "text-sm/xs font-regular text-dark-text-muted",
          actionButton:
            "flex h-7 shrink-0 cursor-pointer items-center rounded-full bg-accent px-3 text-sm/xs font-semibold text-on-accent transition-colors outline-none hover:bg-accent/90 focus-visible:ring-2 focus-visible:ring-dark-text/60",
          cancelButton:
            "shrink-0 cursor-pointer rounded-sm text-sm/xs font-semibold text-dark-text-muted transition-colors outline-none hover:text-dark-text focus-visible:ring-2 focus-visible:ring-dark-text/60",
          closeButton:
            "order-last flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full text-dark-text-muted transition-colors outline-none hover:text-dark-text focus-visible:ring-2 focus-visible:ring-dark-text/60",
          success: "[&_[data-icon]]:text-dark-success",
          error: "[&_[data-icon]]:text-dark-danger",
        },
      }}
    />
  );
}
