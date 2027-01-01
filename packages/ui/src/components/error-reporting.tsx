/**
 * A web app's unexpected errors in the media server's retained log, as `Client.error` lines that
 * name the app. An app mounts `ErrorReporting` once inside its platform provider; it reports what
 * nothing caught, and the app's route error pages and boundaries report what they catch through
 * `useReportAppError`. Reports go out as the signed-in person, none while signed out, a repeated
 * error once per short window, and never throw. `ErrorReporting` also has the page ask before it
 * closes on a change that waits (`askBeforeLeaving`), so every web app does.
 */
import { createMediaServer } from "@lar-media/sdk/promise";
import type { ErrorContext, MediaServer, PlatformSdk } from "@lar-media/sdk/promise";
import { usePlatform } from "@lar-media/sdk/react";
import { createContext, useCallback, useContext, useEffect } from "react";
import type { ReactNode } from "react";

import { asksBeforeLeaving, askBeforeLeaving } from "../lib/leave-warning";

/** The web app a page belongs to, as its error reports name it. */
export interface WebApp {
  readonly name: ErrorContext["app"];
  /** The app's version, from its `package.json`. */
  readonly version: string;
  /** The media server the app's reports and other media routes go to. */
  readonly mediaUrl: string;
}

/** Writes an error the page caught as `kind` to the retained log. */
export type ReportAppError = (cause: unknown, kind: ErrorContext["kind"]) => void;

/**
 * Reports to `server` as `app`, on the page at `location`. The route is the path alone: the
 * account app's links carry their invite, reset, or guest secret after `#` and a device sign-in's
 * code in the query, and neither part is sent.
 */
export const reporterFor =
  (app: WebApp, server: MediaServer, location: Pick<Location, "pathname">) =>
  (cause: unknown, kind: ErrorContext["kind"]): Promise<void> =>
    server.reportCaught(cause, {
      platform: "web",
      app: app.name,
      appVersion: app.version,
      kind,
      route: location.pathname,
    });

/**
 * Reports the errors nothing caught on `page`, uncaught exceptions and unhandled promise
 * rejections, until the returned function stops it. An error event without an error, such as a
 * cross-origin `Script error.` or Chrome's ResizeObserver loop notice, says nothing to act on and
 * is left out.
 */
export const reportUnhandled = (page: EventTarget, report: ReportAppError): (() => void) => {
  const onError = (event: Event) => {
    if ("error" in event && event.error !== null && event.error !== undefined) {
      report(event.error, "uncaught");
    }
  };

  const onRejection = (event: Event) => {
    if ("reason" in event) report(event.reason, "unhandled-rejection");
  };

  page.addEventListener("error", onError);
  page.addEventListener("unhandledrejection", onRejection);

  return () => {
    page.removeEventListener("error", onError);
    page.removeEventListener("unhandledrejection", onRejection);
  };
};

const servers = new WeakMap<PlatformSdk, MediaServer>();

const serverOf = (platform: PlatformSdk, url: string): MediaServer => {
  const known = servers.get(platform);

  if (known !== undefined) return known;

  const server = createMediaServer({ url, session: platform.session });

  servers.set(platform, server);

  return server;
};

const AppContext = createContext<WebApp | null>(null);

const useWebApp = (): WebApp => {
  const app = useContext(AppContext);

  if (app === null) throw new Error("useReportAppError must be used inside ErrorReporting");

  return app;
};

/**
 * The media server's own routes as the signed-in person, one client per platform client, so every
 * caller shares one repeat window for error reports.
 */
export const useMediaServer = (): MediaServer => serverOf(usePlatform(), useWebApp().mediaUrl);

/** Returns a function that writes an error the current page caught to the retained log. */
export const useReportAppError = (): ReportAppError => {
  const app = useWebApp();
  const server = useMediaServer();

  return useCallback(
    (cause, kind) => void reporterFor(app, server, window.location)(cause, kind),
    [app, server],
  );
};

function ReportUnhandledErrors() {
  const report = useReportAppError();

  useEffect(() => reportUnhandled(window, report), [report]);

  return null;
}

function AskBeforeLeaving() {
  const platform = usePlatform();

  useEffect(
    () => (asksBeforeLeaving(navigator.userAgent) ? askBeforeLeaving(window, platform) : undefined),
    [platform],
  );

  return null;
}

/**
 * Names the app for its error reports, reports what nothing caught on the page, and has the page
 * ask before it closes on a change that waits for the server. Mount it once, inside the platform
 * provider and above the router's error pages.
 */
export function ErrorReporting({
  app,
  children,
}: {
  readonly app: WebApp;
  readonly children: ReactNode;
}) {
  return (
    <AppContext value={app}>
      <ReportUnhandledErrors />
      <AskBeforeLeaving />
      {children}
    </AppContext>
  );
}
