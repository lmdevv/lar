import { describe, expect, it } from "vitest";

import { noticeOf } from "./release-notice";

const found = (install: "docker" | "nixos" | "other", available: string | null = "0.12.0") => ({
  enabled: true,
  server: { allowed: true, install, available, checkedAt: 1 },
});

describe("noticeOf", () => {
  it("names the newer release, its notes, its upgrade steps, and the pin for the install", () => {
    expect(noticeOf(found("docker"))).toEqual({
      release: "0.12.0",
      notesUrl: "https://github.com/lmdevv/lar/releases/tag/v0.12.0",
      stepsUrl: "https://github.com/lmdevv/lar/blob/v0.12.0/docs/operations.md#upgrading",
      pin: "LAR_IMAGE=ghcr.io/lmdevv/lar:0.12.0",
    });
    expect(noticeOf(found("nixos"))?.pin).toBe("github:lmdevv/lar/v0.12.0");
    expect(noticeOf(found("other"))?.pin).toBeNull();
  });

  it("shows nothing when the server found nothing newer or never checked", () => {
    expect(noticeOf(found("docker", null))).toBeNull();
    expect(noticeOf({ enabled: true, server: null })).toBeNull();
  });
});
