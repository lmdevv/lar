import { createPlatform } from "@lar-media/sdk/promise";
import { ErrorReporting } from "@lar-media/ui/components/error-reporting";
import type { WebApp } from "@lar-media/ui/components/error-reporting";
import { Spinner } from "@lar-media/ui/components/spinner";
import { RouterProvider, createRouter } from "@tanstack/react-router";
import { StrictMode } from "react";
import type { ReactNode } from "react";
import ReactDOM from "react-dom/client";

import { NotFoundPage, RouteErrorPage } from "./components/shell/route-states";
import { openBrowserSession } from "@lar-media/ui/lib/browser-session";
import { reloadOnStaleChunk } from "@lar-media/ui/lib/stale-build";

import packageJson from "../package.json" with { type: "json" };

import { MEDIA_BASE_URL, PLATFORM_URL, SIGN_IN_URL } from "./env";
import { parseSearch, stringifySearch } from "./lib/search-params";
import { routeTree } from "./routeTree.gen";
import { MoviesSession } from "./session/session";

reloadOnStaleChunk();

/** The origin's one session store, shared with the account client at `/` (ADR 0020). */
const store = await openBrowserSession();

const app: WebApp = { name: "movies", version: packageJson.version, mediaUrl: MEDIA_BASE_URL };

const platform = createPlatform({
  url: PLATFORM_URL,
  signInUrl: SIGN_IN_URL,
  storage: store.sessions,
});

const router = createRouter({
  routeTree,
  basepath: import.meta.env.BASE_URL,
  defaultPreload: "intent",
  defaultPendingMs: 300,
  defaultPendingMinMs: 300,
  scrollRestoration: true,
  parseSearch,
  stringifySearch,
  defaultNotFoundComponent: NotFoundPage,
  defaultErrorComponent: RouteErrorPage,
  defaultPendingComponent: () => (
    <div className="flex min-h-svh items-center justify-center bg-page">
      <Spinner className="size-12 text-text" label="Loading" />
    </div>
  ),
  context: { platform },
  Wrap: function Providers({ children }: { readonly children: ReactNode }) {
    return (
      <MoviesSession platform={platform}>
        <ErrorReporting app={app}>{children}</ErrorReporting>
      </MoviesSession>
    );
  },
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}

const rootElement = document.getElementById("app");

if (!rootElement) {
  throw new Error("Root element not found");
}

if (!rootElement.innerHTML) {
  const root = ReactDOM.createRoot(rootElement);
  root.render(
    <StrictMode>
      <RouterProvider router={router} />
    </StrictMode>,
  );
}
