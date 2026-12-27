import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { parseNameDate, parseTagDate } from "./photo-dates.ts";

/** The last moment these tests take for a date. */
const LATEST = Date.UTC(2099, 11, 31, 23, 59, 59);

const moment = fc.date({
  min: new Date("1900-01-01T00:00:00Z"),
  max: new Date(LATEST),
  noInvalidDate: true,
});

/** `at` without its milliseconds, and never the start of 1970, which means no date. */
const wholeSecond = (at: Date): number => Math.floor(at.getTime() / 1000) * 1000 || 1000;

const digits = (at: number) => new Date(at).toISOString().replaceAll(/\D/gu, "");

describe("dates in tags", () => {
  it("keeps the clock and its offset, whatever they are", () => {
    fc.assert(
      fc.property(moment, fc.integer({ min: -14 * 60, max: 14 * 60 }), (date, offset) => {
        const at = date.getTime() === 0 ? 1 : date.getTime();
        const iso = new Date(at).toISOString();
        const ahead = Math.abs(offset);

        const zone = `${offset < 0 ? "-" : "+"}${String(Math.floor(ahead / 60)).padStart(2, "0")}:${String(ahead % 60).padStart(2, "0")}`;

        const text = `${iso.slice(0, 10).replaceAll("-", ":")} ${iso.slice(11, 23)}${zone}`;

        expect(parseTagDate(text, LATEST)).toEqual({ at, offset, utc: false });
      }),
    );
  });

  it.each([
    "0000:00:00 00:00:00",
    "1970:01:01 00:00:00",
    "0001:01:01 00:00:00",
    "2024:13:01 10:00:00",
    "2023:02:29 10:00:00",
    "2024:07:14 25:00:00",
    "2024:07:14 10:61:00",
    "2024:07-14 10:00:00",
    "1899:12:31 23:59:59",
    "2100:01:01 00:00:00",
    "    :  :     :  :  ",
    "yesterday",
    "2024:07:14",
    "",
  ])("finds no date in %j", (text) => {
    expect(parseTagDate(text, LATEST)).toBeUndefined();
  });

  it.each([
    ["2024-07-14 18:30:05", "2024-07-14T18:30:05Z"],
    ["2024/07/14 18:30:05", "2024-07-14T18:30:05Z"],
    ["2024:07:14 18:30", "2024-07-14T18:30:00Z"],
    // Phones that count the hours from 1 to 24 write the first of a day as its 24th.
    ["2024:07:14 24:10:05", "2024-07-14T00:10:05Z"],
  ])("reads the date %s", (text, at) => {
    expect(parseTagDate(text, LATEST)).toEqual({ at: Date.parse(at), offset: null, utc: false });
  });

  it("reads an offset without a colon", () => {
    expect(parseTagDate("2024:07:14 18:30:05-0330", LATEST)).toMatchObject({ offset: -210 });
  });

  it.each(["+99:00", "-14:01", "+05:75"])("keeps the clock when the offset is %s", (zone) => {
    expect(parseTagDate(`2024:07:14 18:30:00${zone}`, LATEST)).toEqual({
      at: Date.UTC(2024, 6, 14, 18, 30),
      offset: null,
      utc: false,
    });
  });
});

describe("dates in names", () => {
  it.each([
    ["IMG_20240714_183005.jpg", "2024-07-14T18:30:05.000Z"],
    ["PXL_20240714_183005123.jpg", "2024-07-14T18:30:05.123Z"],
    ["20240714183005.jpg", "2024-07-14T18:30:05.000Z"],
    ["2024-07-14 18.30.05.png", "2024-07-14T18:30:05.000Z"],
    ["Screenshot 2024-07-14 at 18.30.05.png", "2024-07-14T18:30:05.000Z"],
    ["Screenshot_2024-07-14-18-30-05-99_abc.jpg", "2024-07-14T18:30:05.000Z"],
    ["20199999_20240714_183005.jpg", "2024-07-14T18:30:05.000Z"],
  ])("reads the time in %s", (name, at) => {
    expect(parseNameDate(name, LATEST)).toEqual({ at: Date.parse(at), timed: true });
  });

  it.each(["IMG-20240714-WA0003.jpg", "2024-07-14.jpg", "2024.07.14_996100.jpg"])(
    "reads the day in %s",
    (name) => {
      expect(parseNameDate(name, LATEST)).toEqual({ at: Date.parse("2024-07-14"), timed: false });
    },
  );

  it.each([
    "IMG_0123.HEIC",
    "DSC02024.ARW",
    "FB_IMG_1720981805123.jpg",
    "120240714.jpg",
    "20241340.jpg",
    "2024-0714.jpg",
    "IMG_21000101_000000.jpg",
    "",
  ])("finds none in %j", (name) => {
    expect(parseNameDate(name, LATEST)).toBeUndefined();
  });

  it("reads back any second a phone names a file by", () => {
    fc.assert(
      fc.property(moment, fc.constantFrom("IMG_", "VID_", "", "MVIMG_"), (date, prefix) => {
        const at = wholeSecond(date);
        const text = digits(at);

        expect(
          parseNameDate(`${prefix}${text.slice(0, 8)}_${text.slice(8, 14)}.jpg`, LATEST),
        ).toEqual({
          at,
          timed: true,
        });
      }),
    );
  });
});
