import { createHash } from "node:crypto";

import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { FileRefused } from "./file-refused";
import { hashFile } from "./hash-file";

const MIB = 1024 * 1024;

describe("hashFile", () => {
  it("gives the sums that are published for SHA-256", async () => {
    // From FIPS 180-2, and of nothing at all.
    const sums = [
      ["", "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"],
      ["abc", "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"],
      [
        "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq",
        "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
      ],
    ] as const;

    const hashes = await Promise.all(sums.map(([text]) => hashFile(new Blob([text]), 7)));

    expect(hashes).toEqual(sums.map(([, sum]) => sum));
  });

  it("gives the same sum however large the pieces are", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uint8Array({ maxLength: 300 }),
        fc.integer({ min: 1, max: 200 }),
        async (bytes, pieceBytes) => {
          expect(await hashFile(new Blob([new Uint8Array(bytes)]), pieceBytes)).toBe(
            createHash("sha256").update(bytes).digest("hex"),
          );
        },
      ),
    );
  });

  it("never asks for more than one piece of the file", async () => {
    const asked: Array<number> = [];

    class Watched extends Blob {
      override slice(start = 0, end = 0): Blob {
        asked.push(end - start);

        return super.slice(start, end);
      }

      override arrayBuffer(): Promise<ArrayBuffer> {
        throw new Error("Read whole");
      }
    }

    await hashFile(new Watched([new Uint8Array(100)]), 40);
    expect(asked).toEqual([40, 40, 20]);
    asked.length = 0;
    await hashFile(new Watched([new Uint8Array(9 * MIB)]));
    expect(asked).toEqual([4 * MIB, 4 * MIB, MIB]);
  });

  it("refuses a file that is shorter than it was", async () => {
    class Cut extends Blob {
      override slice(): Blob {
        return new Blob(["ab"]);
      }
    }

    await expect(hashFile(new Cut(["abcd"]))).rejects.toBeInstanceOf(FileRefused);
  });
});
