import { describe, expect, it } from "vitest";
import * as fc from "fast-check";

import { decoder } from "./icy.ts";

const metadata = (text: string) => {
  const bytes = Buffer.from(text);
  const blocks = Math.ceil(bytes.length / 16);

  return Buffer.concat([Buffer.of(blocks), bytes, Buffer.alloc(blocks * 16 - bytes.length)]);
};

describe("ICY audio", () => {
  const icy = Buffer.concat([
    Buffer.from("abcd"),
    metadata("StreamTitle='L'été';StreamUrl='http://example.org';"),
    Buffer.from("efgh"),
    Buffer.of(0),
    Buffer.from("ijkl"),
    metadata("StreamTitle='';"),
    Buffer.from("mnop"),
    metadata("ignored").subarray(0, 3),
  ]);

  it("strips metadata and padding at arbitrary boundaries including inside a title", async () => {
    await fc.assert(
      fc.property(fc.array(fc.integer({ min: 1, max: icy.length })), (widths) => {
        const decode = decoder(4);
        let offset = 0;

        const decoded = widths.map((width) => {
          const chunk = icy.subarray(offset, offset + width);

          offset += width;

          return decode(chunk);
        });

        decoded.push(decode(icy.subarray(offset)));
        expect(Buffer.concat(decoded.map(({ audio }) => audio)).toString()).toBe(
          "abcdefghijklmnop",
        );
        expect(decoded.flatMap(({ titles }) => titles)).toEqual(["L'été", ""]);
      }),
    );
  });

  it("recognizes single-byte titles across the largest legal block", () => {
    const bytes = Buffer.alloc(255 * 16);

    bytes.write("StreamTitle='Björk';", "latin1");
    const decode = decoder(1);

    const parts = Array.from(Buffer.concat([Buffer.of(97, 255), bytes, Buffer.of(98)]), (byte) =>
      decode(Buffer.of(byte)),
    );

    expect(Buffer.concat(parts.map(({ audio }) => audio)).toString()).toBe("ab");
    expect(parts.flatMap(({ titles }) => titles)).toEqual(["Björk"]);
  });

  it("passes through a station without an interval byte-for-byte", () => {
    expect(decoder(null)(icy)).toEqual({ audio: icy, titles: [] });
  });
});
