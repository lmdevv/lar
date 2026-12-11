import type { ErrorContext, MediaServer } from "@lar-media/sdk/promise";
import { describe, expect, it } from "vitest";

import { reportUnhandled, reporterFor } from "./error-reporting";
import type { ReportAppError, WebApp } from "./error-reporting";

const appNamed = (name: WebApp["name"]): WebApp => ({
  name,
  version: "0.13.0",
  mediaUrl: "https://lar.example",
});

const unused = () => Promise.reject(new Error("The reporter calls only reportCaught"));

/** A media server that keeps every caught error it is handed, as the SDK would send it. */
const recordingServer = () => {
  const caught: Array<{ readonly cause: unknown; readonly context: ErrorContext }> = [];

  const server: MediaServer = {
    run: unused,
    reportError: unused,
    reportClientEvents: unused,
    reportAppEvents: unused,
    reportDeviceEvents: unused,
    reportCaught: (cause, context) => {
      caught.push({ cause, context });

      return Promise.resolve();
    },
  };

  return { server, caught };
};

describe("an app's error reports", () => {
  it("name the app, its version, and the page's path", async () => {
    const { server, caught } = recordingServer();
    const error = new TypeError("Broke");

    await Promise.all(
      (["movies", "music", "account"] as const).map((name) =>
        reporterFor(
          appNamed(name),
          server,
          new URL(`https://lar.example/${name}/x`),
        )(error, "route"),
      ),
    );

    expect(caught.map(({ context }) => context)).toEqual([
      { platform: "web", app: "movies", appVersion: "0.13.0", kind: "route", route: "/movies/x" },
      { platform: "web", app: "music", appVersion: "0.13.0", kind: "route", route: "/music/x" },
      { platform: "web", app: "account", appVersion: "0.13.0", kind: "route", route: "/account/x" },
    ]);
    expect(caught.every(({ cause }) => cause === error)).toBe(true);
  });

  it("carry no link secret or device code from the address", async () => {
    const { server, caught } = recordingServer();

    const addresses = [
      "/invite#InviteCodeQ7mZ2xLp",
      "/reset#ResetCodeW3nK8vRt",
      "/guest#GuestCodeH5jP2sYc",
      "/device?code=WDJB-MJHT",
    ];

    await Promise.all(
      addresses.map((address) =>
        reporterFor(
          appNamed("account"),
          server,
          new URL(`https://lar.example${address}`),
        )(new Error("Broke"), "uncaught"),
      ),
    );

    expect(caught.map(({ context }) => context.route)).toEqual([
      "/invite",
      "/reset",
      "/guest",
      "/device",
    ]);
  });
});

/** An error event as a browser dispatches one, with or without the error it describes. */
const errorEvent = (error: Error | null) => Object.assign(new Event("error"), { error });

const rejectionEvent = (reason: string) =>
  Object.assign(new Event("unhandledrejection"), { reason });

describe("unhandled errors on a page", () => {
  it("report uncaught errors and rejections, and nothing once stopped", () => {
    const page = new EventTarget();
    const heard: Array<[unknown, string]> = [];
    const report: ReportAppError = (cause, kind) => heard.push([cause, kind]);
    const thrown = new Error("Thrown in a timer");

    const stop = reportUnhandled(page, report);

    page.dispatchEvent(errorEvent(thrown));
    page.dispatchEvent(rejectionEvent("offline"));
    stop();
    page.dispatchEvent(errorEvent(new Error("After the page closed")));

    expect(heard).toEqual([
      [thrown, "uncaught"],
      ["offline", "unhandled-rejection"],
    ]);
  });

  it("leave out an error event that carries no error", () => {
    const page = new EventTarget();
    const heard: Array<unknown> = [];

    reportUnhandled(page, (cause) => heard.push(cause));
    page.dispatchEvent(errorEvent(null));
    page.dispatchEvent(new Event("error"));

    expect(heard).toEqual([]);
  });
});
