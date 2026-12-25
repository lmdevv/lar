import { ARTIST_ARTWORK_MAX_BYTES } from "@lar-media/contracts/artist-artwork";
import { Option, Result } from "effect";
import { describe, expect, it } from "vitest";

import {
  inspectImage,
  validateManualUpload,
  validateRemoteBanner,
  validateRemotePortrait,
} from "./image-validate.ts";
import { fakeJpeg, fakePng, fakeWebpVp8, fakeWebpVp8l, fakeWebpVp8x } from "./testing.ts";

describe("inspectImage", () => {
  it("parses PNG, baseline/progressive JPEG, and VP8/VP8L/VP8X WebP dimensions", () => {
    expect(inspectImage(fakePng(800, 800))).toEqual(
      Option.some({ format: "png", width: 800, height: 800 }),
    );
    expect(inspectImage(fakeJpeg(1920, 1080, 0xc0))).toEqual(
      Option.some({ format: "jpeg", width: 1920, height: 1080 }),
    );
    expect(inspectImage(fakeJpeg(1000, 1000, 0xc2))).toEqual(
      Option.some({ format: "jpeg", width: 1000, height: 1000 }),
    );
    expect(inspectImage(fakeWebpVp8(1200, 600))).toEqual(
      Option.some({ format: "webp", width: 1200, height: 600 }),
    );
    expect(inspectImage(fakeWebpVp8l(640, 480))).toEqual(
      Option.some({ format: "webp", width: 640, height: 480 }),
    );
    expect(inspectImage(fakeWebpVp8x(2560, 1440))).toEqual(
      Option.some({ format: "webp", width: 2560, height: 1440 }),
    );
  });

  it("rejects non-image payloads, GIFs, and truncated headers", () => {
    expect(Option.isNone(inspectImage(new Uint8Array(0)))).toBe(true);
    expect(Option.isNone(inspectImage(Buffer.from("not an image")))).toBe(true);
    expect(Option.isNone(inspectImage(Buffer.from("GIF89a\x01\x00\x01\x00")))).toBe(true);
    expect(
      Option.isNone(inspectImage(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"))),
    ).toBe(true);
    expect(Option.isNone(inspectImage(fakePng(800, 800).subarray(0, 16)))).toBe(true);
    expect(Option.isNone(inspectImage(Uint8Array.of(0xff, 0xd8, 0xff, 0xd9)))).toBe(true);
  });
});

describe("artist artwork validators", () => {
  it("validates remote portraits against size, minimum dimensions, and aspect ratio", () => {
    expect(Result.isSuccess(validateRemotePortrait(fakeJpeg(1000, 1000)))).toBe(true);
    expect(Result.isSuccess(validateRemotePortrait(fakePng(600, 800)))).toBe(true);
    expect(Result.isSuccess(validateRemotePortrait(fakeWebpVp8x(1200, 600)))).toBe(true);

    expect(Result.isFailure(validateRemotePortrait(fakePng(399, 400)))).toBe(true);
    expect(Result.isFailure(validateRemotePortrait(fakePng(400, 399)))).toBe(true);
    expect(Result.isFailure(validateRemotePortrait(fakePng(1600, 500)))).toBe(true);
    expect(Result.isFailure(validateRemotePortrait(fakePng(400, 1000)))).toBe(true);
  });

  it("validates remote widescreen banners against width, height, and aspect ratio", () => {
    expect(Result.isSuccess(validateRemoteBanner(fakeJpeg(1920, 1080)))).toBe(true);
    expect(Result.isSuccess(validateRemoteBanner(fakePng(1000, 350)))).toBe(true);
    expect(Result.isSuccess(validateRemoteBanner(fakeWebpVp8(1600, 900)))).toBe(true);

    expect(Result.isFailure(validateRemoteBanner(fakePng(999, 600)))).toBe(true);
    expect(Result.isFailure(validateRemoteBanner(fakePng(1400, 349)))).toBe(true);
    expect(Result.isFailure(validateRemoteBanner(fakePng(1000, 1000)))).toBe(true);
    expect(Result.isFailure(validateRemoteBanner(fakePng(2600, 400)))).toBe(true);
  });

  it("validates manual uploads with flexible aspect ratios while blocking tiny, corrupt, or oversized files", () => {
    expect(Result.isSuccess(validateManualUpload(fakePng(100, 100), "portrait"))).toBe(true);
    expect(Result.isSuccess(validateManualUpload(fakeJpeg(300, 300), "cover"))).toBe(true);
    expect(Result.isFailure(validateManualUpload(fakePng(99, 100), "portrait"))).toBe(true);
    expect(Result.isFailure(validateManualUpload(fakePng(100, 99), "cover"))).toBe(true);
    expect(Result.isFailure(validateManualUpload(Buffer.from("plain text"), "portrait"))).toBe(
      true,
    );

    // A few bytes that claim an image too large to decode.
    expect(Result.isSuccess(validateManualUpload(fakePng(10_000, 10_000), "cover"))).toBe(true);
    expect(Result.isFailure(validateManualUpload(fakePng(10_000, 10_001), "cover"))).toBe(true);
    expect(Result.isFailure(validateRemotePortrait(fakePng(20_000, 20_000)))).toBe(true);

    const oversized = new Uint8Array(ARTIST_ARTWORK_MAX_BYTES + 1);

    oversized.set(fakePng(1000, 1000), 0);
    expect(Result.isFailure(validateManualUpload(oversized, "portrait"))).toBe(true);
    expect(Result.isFailure(validateRemotePortrait(oversized))).toBe(true);
    expect(Result.isFailure(validateRemoteBanner(oversized))).toBe(true);
  });
});
