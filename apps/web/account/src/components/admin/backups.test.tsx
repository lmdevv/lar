import { Brand } from "effect";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { BackupsView, formatBytes, takenLabel } from "./backups";
import type { Paged } from "@lar-media/ui/lib/pages";
import { loaded, noop, textOf } from "./testing";
import type { Backup } from "./types";

const backupId = Brand.nominal<Backup["id"]>();

const NOW = new Date(2026, 10, 10, 12).getTime();

const nightly: Backup = {
  id: backupId("b1"),
  fileName: "media-nightly-2026-11-10T03-00-00-000Z.zip",
  sizeBytes: 182_000_000,
  trigger: "nightly",
  takenAt: new Date(2026, 10, 10, 3).getTime(),
};

const manual: Backup = {
  id: backupId("b2"),
  fileName: "media-manual-2026-11-01T09-30-00-000Z.zip",
  sizeBytes: 4_100_000_000,
  trigger: "manual",
  takenAt: new Date(2026, 10, 1, 9, 30).getTime(),
};

const backups = (list: Paged<Backup>, job: "queued" | "running" | null = null) => (
  <BackupsView
    backups={list}
    selected={null}
    running={null}
    job={job}
    now={NOW}
    onBackUp={noop}
    onSelect={noop}
    onRestore={noop}
  />
);

describe("formatBytes", () => {
  it("writes decimal units with a decimal from GB up", () => {
    expect(formatBytes(182_000_000)).toBe("182 MB");
    expect(formatBytes(4_100_000_000)).toBe("4.1 GB");
    expect(formatBytes(0)).toBe("0 B");
  });
});

describe("takenLabel", () => {
  it("names today and yesterday", () => {
    expect(takenLabel(nightly.takenAt, NOW)).toMatch(/ · today$/u);
    expect(takenLabel(new Date(2026, 10, 9, 3).getTime(), NOW)).toMatch(/ · yesterday$/u);
    expect(takenLabel(manual.takenAt, NOW)).not.toContain(" · ");
  });
});

describe("BackupsView", () => {
  it("counts the kept backups only once every page is loaded", () => {
    expect(textOf(backups(loaded([nightly, manual])))).toContain("2 kept · oldest");
    expect(textOf(backups(loaded([nightly], true)))).not.toContain("kept");
  });

  it("keeps Back up now off for the whole backup job on the server", () => {
    const backUp = (job: "queued" | "running" | null) =>
      /<button[^>]*disabled=""[^>]*>.*?(Back up now|Backup queued|Backing up…)<\/button>/u.test(
        renderToStaticMarkup(backups(loaded([nightly]), job)),
      );

    expect(backUp(null)).toBe(false);
    expect(backUp("queued")).toBe(true);
    expect(backUp("running")).toBe(true);
    expect(textOf(backups(loaded([nightly]), "queued"))).toContain("Backup queued");
    expect(textOf(backups(loaded([nightly]), "running"))).toContain("Backing up…");
  });
});
