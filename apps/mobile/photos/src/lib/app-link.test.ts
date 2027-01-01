import { PHOTOS_ROUTES } from "@lar-media/contracts/app-routes";
import { describe, expect, it } from "vitest";

import { pathFor } from "./app-link";

describe("a link the app is opened with", () => {
  it("opens the screen it names", () => {
    for (const link of [
      "larphotos://",
      "larphotos:///",
      "larphotos://albums",
      "larphotos:///albums/",
      "larphotos://approve-device",
      "larphotos://approve-device/ABCD-1234?from=camera",
      "larphotos://approve-device?code=a/b#c",
      "/approve-device/ABCD-1234",
      "/",
    ]) {
      expect([pathFor(link, true), pathFor(link, false)]).toEqual([link, link]);
    }
  });

  it("opens every screen the app has but those of Expo Router and the sheet of an open photo", () => {
    const unopened = PHOTOS_ROUTES.filter((route) => {
      const path = route.replaceAll(/\/\([^)]+\)/gu, "").replace(/\[\w+\]/u, "x");

      return pathFor(`larphotos:/${path}`, false) === null;
    });

    // An invite and a reset link wait until it is known who is signed in.
    expect(unopened).toEqual([
      "/(app)/photo-details",
      "/(entry)/invite/[code]",
      "/(entry)/reset/[token]",
      "/+not-found",
      "/_sitemap",
    ]);
  });

  it("leaves the app where it is for a link to nothing it has, or starts it as usual", () => {
    for (const link of [
      "larphotos://photos/2024",
      "larphotos://albums/12",
      "larphotos://photo-details?photo=abc",
      "larphotos://approve-device/ABCD/1234",
      "larphotos://_sitemap",
      "larphotos://+not-found",
      "larphotos://nowhere?next=/albums",
      "larphotos://invite/abc?server=lar.example",
      // No invite or reset link, by its code.
      "larphotos://invite/bad%20code?server=lar.example",
      "larphotos://reset/%E0%A4%A?server=lar.example",
      "/invite/bad%20code",
      "larphotos://expo-development-client/?url=http%3A%2F%2Flocalhost%3A8081",
      "https://lar.example/invite#abc",
    ]) {
      expect([pathFor(link, true), pathFor(link, false)]).toEqual(["/", null]);
    }
  });
});
