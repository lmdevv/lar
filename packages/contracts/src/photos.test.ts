import { describe, expect, it } from "vitest";

import { originalPath, partPath, uploadedFile } from "./photos";

const at = (name: string) => originalPath({ vaultId: "v1", uploadId: "u1", name });

describe("the paths of an upload", () => {
  it("name its original by IDs and a known ending, whatever its file is called", () => {
    expect(at("Beach.JPG")).toBe("originals/v1/u1.jpg");
    expect(at("../../etc/passwd")).toBe("originals/v1/u1.bin");
    expect(at("a.jpg/../../b")).toBe("originals/v1/u1.bin");
  });

  it("lead back to the upload, and no other path does", () => {
    const original = originalPath({ vaultId: "v1", uploadId: "u1", name: "a.heic" });

    expect(uploadedFile(original)).toEqual({ kind: "original", uploadId: "u1" });
    expect(uploadedFile(partPath("u1"))).toEqual({ kind: "part", uploadId: "u1" });
    expect(
      ["derived/p1", "derived/p1/v1", "originals/v1", "originals/v1/x/u1.jpg", "incoming"].map(
        uploadedFile,
      ),
    ).toEqual([null, null, null, null, null]);
  });
});
