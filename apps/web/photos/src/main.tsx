import { createPlatform } from "@lar-media/sdk/promise";
import { PlatformClientProvider } from "@lar-media/sdk/react";
import { ErrorReporting } from "@lar-media/ui/components/error-reporting";
import type { WebApp } from "@lar-media/ui/components/error-reporting";
import { openBrowserSession } from "@lar-media/ui/lib/browser-session";
import { reloadOnStaleChunk } from "@lar-media/ui/lib/stale-build";
import { RouterProvider, createRouter } from "@tanstack/react-router";
import { StrictMode } from "react";
import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";

import packageJson from "../package.json" with { type: "json" };

import { MEDIA_BASE_URL, PLATFORM_URL, SIGN_IN_URL } from "./env";
import { routeTree } from "./routeTree.gen";
import { PageNotFound, RouteErrorScreen } from "./shell/states";

reloadOnStaleChunk();

/** The origin's one session store, shared with the account client at `/` (ADR 0020). */
const store = await openBrowserSession();

const app: WebApp = { name: "photos", version: packageJson.version, mediaUrl: MEDIA_BASE_URL };

const platform = createPlatform({
  url: PLATFORM_URL,
  signInUrl: SIGN_IN_URL,
  storage: store.sessions,
});

// The harness route exists only on the development server: a build drops this branch, and with it
// the harness and its generated photos.
if (import.meta.env.DEV) {
  const { addHarness } = await import("./harness/route");

  addHarness();
}

const router = createRouter({
  routeTree,
  context: { platform },
  basepath: import.meta.env.BASE_URL,
  defaultPreload: "intent",
  defaultPendingMs: 300,
  defaultPendingMinMs: 300,
  defaultErrorComponent: RouteErrorScreen,
  defaultNotFoundComponent: PageNotFound,
  scrollRestoration: true,
  // An open photo is over its screen, so opening and closing one leaves the screen where it was.
  getScrollRestorationKey: ({ pathname }) => pathname,
  Wrap: function Providers({ children }: { readonly children: ReactNode }) {
    return (
      <PlatformClientProvider platform={platform}>
        <ErrorReporting app={app}>{children}</ErrorReporting>
      </PlatformClientProvider>
    );
  },
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}

const rootElement = document.getElementById("app");

if (rootElement === null) throw new Error("The #app element is missing from index.html");

createRoot(rootElement).render(
  <StrictMode>
    <RouterProvider router={router} />
  </StrictMode>,
);
