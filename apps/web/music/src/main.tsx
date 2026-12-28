import "@fontsource-variable/inter/index.css";
import "@fontsource-variable/geist-mono/index.css";

import { createPlatform } from "@lar-media/sdk/promise";
import { ErrorReporting } from "@lar-media/ui/components/error-reporting";
import type { WebApp } from "@lar-media/ui/components/error-reporting";
import { openBrowserSession } from "@lar-media/ui/lib/browser-session";
import { reloadOnStaleChunk } from "@lar-media/ui/lib/stale-build";
import { RouterProvider, createRouter } from "@tanstack/react-router";
import { StrictMode } from "react";
import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";

import packageJson from "../package.json" with { type: "json" };

import { LazyPageNotFound, LazyRouteError } from "./components/lazy-route-error";
import { MEDIA_BASE_URL, PLATFORM_URL, SIGN_IN_URL } from "./env";
import { parseSearch, stringifySearch } from "./lib/search-params";
import { whenSettled } from "./lib/when-settled";
import { routeTree } from "./routeTree.gen";
import { MusicSession } from "./session/session";

reloadOnStaleChunk();

/** The origin's one session store, shared with the account client at `/` (ADR 0020). */
const store = await openBrowserSession();

const app: WebApp = { name: "music", version: packageJson.version, mediaUrl: MEDIA_BASE_URL };

const platform = createPlatform({
  url: PLATFORM_URL,
  signInUrl: SIGN_IN_URL,
  storage: store.sessions,
  countMutation: (name) =>
    name.startsWith("music.playlists.") ||
    name === "music.likes.set" ||
    (name.startsWith("music.queue.") &&
      name !== "music.queue.jump" &&
      name !== "music.queue.play") ||
    name === "core.settings.set" ||
    name === "core.accounts.me.setDisplayName",
});

const router = createRouter({
  routeTree,
  context: { platform },
  basepath: import.meta.env.BASE_URL,
  defaultPreload: "intent",
  defaultPendingMs: 300,
  defaultPendingMinMs: 300,
  defaultErrorComponent: LazyRouteError,
  defaultNotFoundComponent: LazyPageNotFound,
  scrollRestoration: true,
  // The shell scrolls in `main`, not the window: a new page starts at its top there.
  scrollToTopSelectors: ["#main"],
  parseSearch,
  stringifySearch,
  Wrap: function Providers({ children }: { readonly children: ReactNode }) {
    return (
      <MusicSession platform={platform}>
        <ErrorReporting app={app}>{children}</ErrorReporting>
      </MusicSession>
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

whenSettled(() => {
  import("./components/route-error").catch(() => undefined);
});
