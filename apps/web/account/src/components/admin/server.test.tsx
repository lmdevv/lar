import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { ServerView } from "./server";
import type { ServerState } from "./server";
import { noop, textOf } from "./testing";
import type { ServerStatus, UpdatesStatus } from "./types";

const NOW = Date.UTC(2026, 10, 10, 12);

const MINUTE_MS = 60 * 1000;

const gpu = {
  node: "renderD128",
  opened: true,
  pci: "8086:56a5 rev 05",
  kernelDriver: "i915",
  userDriver: "Intel iHD driver 26.3.5",
  checkedAt: NOW - 60 * MINUTE_MS,
};

const capability = (
  key: string,
  status: "unknown" | "verified" | "unsupported",
  quarantineEndsAt: number | "restart" | null = null,
) => ({
  key,
  domain: key.slice(key.indexOf(".") + 1, key.indexOf(":")),
  status,
  source: "probe" as const,
  checkedAt: NOW - 50 * MINUTE_MS,
  reason: status === "verified" ? ("passed" as const) : ("refused" as const),
  quarantineEndsAt,
});

type Transcoding = NonNullable<ServerStatus>["transcoding"];

const transcoding: Transcoding = {
  build: { version: "9.0.2", kernel: "6.18.63", checkedAt: NOW - 60 * MINUTE_MS },
  devices: [
    { ...gpu, domain: "qsv" },
    { ...gpu, domain: "vaapi" },
  ],
  capabilities: [
    capability("decode.qsv:h264/yuv420p", "verified"),
    capability("decode.qsv:h264/yuv420p10le", "unsupported"),
    capability("encode.qsv:h264/8/cbr", "verified"),
    capability("scale.qsv:8>8", "verified"),
    capability("tonemap.qsv:pq", "verified", NOW + 15 * MINUTE_MS),
    capability("tonemap.vaapi:pq", "verified", NOW - MINUTE_MS),
  ],
};

const reported: NonNullable<ServerStatus> = {
  version: "0.4.1",
  activeStreams: 2,
  runsAwaitingExit: 1,
  startedAt: NOW - 60 * MINUTE_MS,
  reportedAt: NOW - MINUTE_MS,
  transcoding,
};

const server = (
  state: ServerState,
  databaseVersion: string | null = "0.2.0",
  updates: UpdatesStatus | null = null,
) => (
  <ServerView
    state={state}
    databaseVersion={databaseVersion}
    updates={updates}
    savingUpdates={false}
    onUpdates={noop}
    mediaUrl="https://media.example.com"
    databaseUrl="https://media.example.com/convex"
    now={NOW}
  />
);

/** A server whose update check found 0.12.0 for an install of `install`. */
const found = (install: "docker" | "nixos" | "other"): UpdatesStatus => ({
  enabled: true,
  server: { allowed: true, install, available: "0.12.0", checkedAt: NOW },
});

/** A server whose update check found nothing newer. */
const checking = (enabled: boolean, allowed: boolean): UpdatesStatus => ({
  enabled,
  server: { allowed, install: "docker", available: null, checkedAt: null },
});

const markup = (updates: UpdatesStatus) =>
  renderToStaticMarkup(server({ kind: "ready", status: reported }, "0.2.0", updates));

describe("ServerView", () => {
  it("shows the server's address as a QR code and a copy field, whatever the media service reports", () => {
    for (const state of [{ kind: "loading" }, { kind: "ready", status: null }] as const) {
      const view = server(state);

      expect(renderToStaticMarkup(view)).toMatch(/aria-label="Server address as a QR code"/u);
      expect(textOf(view)).toContain("Server address https://media.example.com Copy");
    }
  });

  it("shows a running server's GPU, its capabilities, its streams, and its addresses", () => {
    const text = textOf(server({ kind: "ready", status: reported }));

    expect(text).toContain("media.example.com · media service running");
    expect(text).toContain(
      "Hardware transcoding Detected 8086:56a5 rev 05 · i915 · QSV, VA-API · Intel iHD driver 26.3.5",
    );
    expect(text, "a quarantine that ended no longer counts").toContain(
      "5 verified 1 unsupported 1 quarantined",
    );
    expect(text).toContain("tonemap.qsv:pq · until");
    expect(text).not.toContain("tonemap.vaapi:pq");
    expect(text).toContain("Playing now 2");
    expect(text).toContain("Streams stopping 1");
    expect(text).toContain("Media service https://media.example.com · 0.4.1");
    expect(text).toContain("Database https://media.example.com/convex · 0.2.0");
  });

  it("says CPU only when the server found no GPU, and not opened for one ffmpeg could not open", () => {
    const cpuOnly = textOf(
      server({
        kind: "ready",
        status: { ...reported, transcoding: { ...transcoding, devices: [], capabilities: [] } },
      }),
    );

    expect(cpuOnly).toContain("Not detected CPU only 0 verified 0 unsupported");
    expect(cpuOnly).not.toContain("quarantined");

    const closed = textOf(
      server({
        kind: "ready",
        status: {
          ...reported,
          transcoding: {
            ...transcoding,
            devices: [{ ...gpu, domain: "qsv", opened: false, userDriver: null }],
          },
        },
      }),
    );

    expect(closed).toContain("Not detected 8086:56a5 rev 05 · i915 · not opened");
  });

  it("names a quarantine that lasts until the server restarts", () => {
    const text = textOf(
      server({
        kind: "ready",
        status: {
          ...reported,
          transcoding: {
            ...transcoding,
            capabilities: [capability("encode.qsv:h264/8/cbr", "verified", "restart")],
          },
        },
      }),
    );

    expect(text).toContain("encode.qsv:h264/8/cbr · until restart");
  });

  it("calls a server that stopped reporting not responding", () => {
    const text = textOf(
      server({ kind: "ready", status: { ...reported, reportedAt: NOW - 11 * MINUTE_MS } }),
    );

    expect(text).toContain("media service not responding");
    expect(text).toContain("Unknown");
    expect(text).toContain("Playing now —");
  });

  it("says when the media service never reported", () => {
    const text = textOf(server({ kind: "ready", status: null }, null));

    expect(text).toContain("media service has not reported");
    expect(text).toContain("Media service https://media.example.com Running since —");
    expect(text).toContain("Database https://media.example.com/convex");
  });

  it("opens with a newer release, its notes and upgrade steps, and the pin for this install", () => {
    const docker = server({ kind: "ready", status: reported }, "0.2.0", found("docker"));

    expect(textOf(docker)).toContain(
      "media service running Lar 0.12.0 is available Release notes Upgrade steps LAR_IMAGE=ghcr.io/lmdevv/lar:0.12.0 Copy Hardware transcoding",
    );
    expect(renderToStaticMarkup(docker)).toContain(
      'href="https://github.com/lmdevv/lar/releases/tag/v0.12.0" target="_blank"',
    );
    expect(renderToStaticMarkup(docker)).toContain(
      'href="https://github.com/lmdevv/lar/blob/v0.12.0/docs/operations.md#upgrading" target="_blank"',
    );
    expect(textOf(server({ kind: "ready", status: reported }, "0.2.0", found("nixos")))).toContain(
      "Upgrade steps github:lmdevv/lar/v0.12.0 Copy",
    );
    expect(textOf(server({ kind: "ready", status: reported }, "0.2.0", found("other")))).toContain(
      "Lar 0.12.0 is available Release notes Upgrade steps Hardware transcoding",
    );
  });

  it("ends with the update check's switch, held off while the server's settings turn it off", () => {
    expect(
      textOf(server({ kind: "ready", status: reported }, "0.2.0", checking(true, true))),
    ).toMatch(/Database .* Check for updates $/u);
    expect(markup(checking(true, true))).toContain('aria-checked="true"');
    expect(markup(checking(false, true))).toContain('aria-checked="false"');
    expect(markup(checking(true, true))).not.toContain('aria-disabled="true"');

    const held = server({ kind: "ready", status: reported }, "0.2.0", checking(true, false));

    expect(textOf(held)).toContain("Check for updates Off in this server's settings");
    expect(renderToStaticMarkup(held)).toContain('aria-checked="false"');
    expect(renderToStaticMarkup(held)).toContain('aria-disabled="true"');
    expect(textOf(held)).not.toContain("is available");
  });

  it("shows a failure with Try again", () => {
    expect(textOf(server({ kind: "failed", message: "Offline", retry: noop }))).toContain(
      "Offline Try again",
    );
  });
});
