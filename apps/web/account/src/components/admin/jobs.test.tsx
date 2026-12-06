import { Brand } from "effect";
import { describe, expect, it } from "vitest";

import { JobRowView, jobFacts, jobTitle } from "./jobs";
import { disabledButton, noop, textOf } from "./testing";
import type { Job, LibraryId } from "./types";

const libraryId = Brand.nominal<LibraryId>();

const jobId = Brand.nominal<Job["jobId"]>();

const musicLibrary = { libraryId: libraryId("l1"), name: "Music", level: "manage" as const };

const job = (fields: Partial<Job>): Job => ({
  jobId: jobId("j1"),
  kind: "music.scan",
  status: "running",
  library: musicLibrary,
  attempts: 1,
  done: 7,
  total: 28,
  message: "probing",
  error: null,
  canceling: false,
  createdAt: 0,
  finishedAt: null,
  ...fields,
});

const row = (shown: Job) => (
  <JobRowView job={shown} running={null} onCancel={noop} onRetry={noop} />
);

describe("jobTitle and jobFacts", () => {
  it("name a scan by its library and say how far it got", () => {
    expect(jobTitle(job({}))).toBe("Music");
    expect(jobFacts(job({}))).toBe("Music · Running · 7 / 28");
    expect(jobFacts(job({ status: "queued", done: 0 }))).toBe("Music · Waiting");
  });

  it("name another kind by what it does, and count its attempts once it was tried again", () => {
    const backup = job({
      kind: "server.backup",
      library: null,
      status: "failed",
      attempts: 3,
      finishedAt: null,
    });

    expect(jobTitle(backup)).toBe("Backup");
    expect(jobFacts(backup)).toBe("Failed · attempt 3");
  });
});

describe("JobRowView", () => {
  it("offers Cancel while a scan runs, and waits while a cancel lands", () => {
    expect(textOf(row(job({})))).toContain("Cancel");
    expect(disabledButton(row(job({ canceling: true })), "Canceling…")).toBe(true);
  });

  it("offers Retry after a scan failed and shows its error", () => {
    const failed = textOf(row(job({ status: "failed", error: "Folder is gone" })));

    expect(failed).toContain("Retry");
    expect(failed).toContain("Folder is gone");
  });

  it("offers nothing to someone who only views the library, nor on another kind", () => {
    const viewer = textOf(row(job({ library: { ...musicLibrary, level: "view" } })));
    const backup = textOf(row(job({ kind: "server.backup", library: null })));

    expect(viewer).not.toContain("Cancel");
    expect(backup).not.toContain("Cancel");
  });
});
