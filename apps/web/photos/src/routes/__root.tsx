import type { PlatformSdk } from "@lar-media/sdk/promise";
import { useReportAppError } from "@lar-media/ui/components/error-reporting";
import { useFocusPolicy } from "@lar-media/ui/lib/focus-policy";
import { useReleaseOffer } from "@lar-media/ui/lib/server-release";
import {
  CatchBoundary,
  HeadContent,
  Outlet,
  createRootRouteWithContext,
} from "@tanstack/react-router";
import { ThemeProvider } from "next-themes";
import { Suspense, lazy } from "react";

import "../index.css";

const Toaster = lazy(async () => ({
  default: (await import("@lar-media/ui/components/sonner")).Toaster,
}));

/** What every route can read from the router context. */
export interface RouterAppContext {
  /** The page's platform client, which route loaders preload into for the screens they open. */
  readonly platform: PlatformSdk;
}

export const Route = createRootRouteWithContext<RouterAppContext>()({
  component: RootComponent,
  head: () => ({
    meta: [
      { title: "Lar Photos" },
      { name: "description", content: "Your photos and home videos, on your own server" },
    ],
    links: [
      { rel: "icon", href: `${import.meta.env.BASE_URL}favicon.ico`, sizes: "48x48" },
      { rel: "icon", href: `${import.meta.env.BASE_URL}favicon.svg`, type: "image/svg+xml" },
      { rel: "apple-touch-icon", href: `${import.meta.env.BASE_URL}apple-touch-icon.png` },
      { rel: "manifest", href: `${import.meta.env.BASE_URL}manifest.webmanifest` },
    ],
  }),
});

const NoToaster = () => null;

function RootComponent() {
  const { platform } = Route.useRouteContext();

  const report = useReportAppError();

  useFocusPolicy();
  useReleaseOffer(platform);

  return (
    <ThemeProvider
      attribute="class"
      defaultTheme="system"
      enableSystem
      storageKey="photos-theme"
      scriptProps={{ type: "application/json" }}
    >
      <HeadContent />
      <Outlet />
      <CatchBoundary
        getResetKey={() => 0}
        errorComponent={NoToaster}
        onCatch={(error) => report(error, "render")}
      >
        <Suspense fallback={null}>
          <Toaster
            offset={{ bottom: "var(--toast-bottom)" }}
            mobileOffset={{ bottom: "var(--toast-bottom)" }}
          />
        </Suspense>
      </CatchBoundary>
    </ThemeProvider>
  );
}
