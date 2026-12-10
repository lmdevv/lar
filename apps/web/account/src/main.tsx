import { createPlatform } from "@lar-media/sdk/promise";
import { PlatformClientProvider } from "@lar-media/sdk/react";
import { ErrorReporting } from "@lar-media/ui/components/error-reporting";
import type { WebApp } from "@lar-media/ui/components/error-reporting";
import { RouterProvider, createRouter } from "@tanstack/react-router";
import { StrictMode } from "react";
import type { ReactNode } from "react";
import ReactDOM from "react-dom/client";

import { openBrowserSession } from "@lar-media/ui/lib/browser-session";
import { reloadOnStaleChunk } from "@lar-media/ui/lib/stale-build";

import packageJson from "../package.json" with { type: "json" };

import { MEDIA_BASE_URL, PLATFORM_URL, SIGN_IN_URL } from "./env";
import { RouteErrorScreen } from "./screens/states";
import { showsLinkSecret, takeLinkSecret } from "./session/link-secret";
import { routeTree } from "./routeTree.gen";

reloadOnStaleChunk();

const linkSecret = takeLinkSecret(window.location, window.history);

// A link opened over a page already showing changes only the hash, which loads nothing; loading
// the page again takes its secret before the router starts.
window.addEventListener("hashchange", () => {
  if (showsLinkSecret(window.location)) window.location.reload();
});

const app: WebApp = { name: "account", version: packageJson.version, mediaUrl: MEDIA_BASE_URL };

const store = await openBrowserSession();

const platform = createPlatform({
  url: PLATFORM_URL,
  signInUrl: SIGN_IN_URL,
  storage: store.sessions,
});

const router = createRouter({
  routeTree,
  defaultPreload: "intent",
  defaultPendingMs: 300,
  defaultPendingMinMs: 300,
  scrollRestoration: true,
  defaultErrorComponent: RouteErrorScreen,
  context: {
    store,
    linkSecret,
    platform,
  },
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

if (rootElement === null) throw new Error("Root element not found");

ReactDOM.createRoot(rootElement).render(
  <StrictMode>
    <RouterProvider router={router} />
  </StrictMode>,
);
