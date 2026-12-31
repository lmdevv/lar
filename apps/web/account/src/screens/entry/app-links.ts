/** The Lar iOS apps' own links that open one invite, for the apps on a phone. */
export interface InviteAppLinks {
  readonly movies: string;
  readonly music: string;
  readonly photos: string;
}

/**
 * The links that open the invite `code` on `server` in each Lar iOS app, in the shapes the apps'
 * link parsers read: `movies://invite?server=…&code=…`, `music://invite/<code>?server=…`, and
 * `larphotos://invite/<code>?server=…`. Opening one hands it to the app, so the code reaches no
 * request line.
 */
export const inviteAppLinks = (server: string, code: string): InviteAppLinks => ({
  movies: `movies://invite?server=${encodeURIComponent(server)}&code=${encodeURIComponent(code)}`,
  music: `music://invite/${encodeURIComponent(code)}?server=${encodeURIComponent(server)}`,
  photos: `larphotos://invite/${encodeURIComponent(code)}?server=${encodeURIComponent(server)}`,
});

/**
 * Whether this browser runs on an iPhone or an iPad, where the Lar apps can open their links.
 * Safari on an iPad names itself a Mac, so a Mac with a touch screen counts as an iPad.
 */
export const onIphoneOrIpad = (browser: Pick<Navigator, "userAgent" | "maxTouchPoints">): boolean =>
  /iPhone|iPad|iPod/u.test(browser.userAgent) ||
  (/Macintosh/u.test(browser.userAgent) && browser.maxTouchPoints > 1);
