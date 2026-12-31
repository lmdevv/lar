import { describe, expect, it } from "vitest";

import { inviteAppLinks, onIphoneOrIpad } from "./app-links";

const IPHONE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";

const IPAD_AS_MAC =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15";

const LINUX =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";

describe("inviteAppLinks", () => {
  it("names the server and the code in each app's own link", () => {
    expect(inviteAppLinks("http://192.168.1.20:8080", "mi_abc123.Zx-9_q")).toEqual({
      movies: "movies://invite?server=http%3A%2F%2F192.168.1.20%3A8080&code=mi_abc123.Zx-9_q",
      music: "music://invite/mi_abc123.Zx-9_q?server=http%3A%2F%2F192.168.1.20%3A8080",
      photos: "larphotos://invite/mi_abc123.Zx-9_q?server=http%3A%2F%2F192.168.1.20%3A8080",
    });
  });
});

describe("onIphoneOrIpad", () => {
  it("knows an iPhone, and an iPad's Safari by its touch screen though it names a Mac", () => {
    expect(onIphoneOrIpad({ userAgent: IPHONE, maxTouchPoints: 5 })).toBe(true);
    expect(onIphoneOrIpad({ userAgent: IPAD_AS_MAC, maxTouchPoints: 5 })).toBe(true);
  });

  it("leaves out a Mac and other computers", () => {
    expect(onIphoneOrIpad({ userAgent: IPAD_AS_MAC, maxTouchPoints: 0 })).toBe(false);
    expect(onIphoneOrIpad({ userAgent: LINUX, maxTouchPoints: 0 })).toBe(false);
  });
});
