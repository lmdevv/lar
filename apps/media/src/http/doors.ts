/**
 * The install's two doors (ADR 0007): the household's address, `MEDIA_BASE_URL`, and the public
 * guest address, `MEDIA_GUEST_URL`, which serves guest links and nothing else. Caddy routes only
 * the guest paths on the guest door and names the guest host on every request it passes on from
 * there, so the media service tells the doors apart by the request's host. Every absolute URL the
 * service answers starts with the address of the door the request came in at, so a guest's player
 * fetches its streams where the guest reached the install.
 */
import { Option } from "effect";

import type * as MediaConfig from "../media-config.ts";

/** The door a request came in at, with the address every absolute URL answered there starts with. */
export type Door =
  | { readonly kind: "household"; readonly baseUrl: string }
  | { readonly kind: "guest"; readonly baseUrl: MediaConfig.GuestUrl };

type Addresses = Pick<MediaConfig.Interface, "mediaBaseUrl" | "guestUrl">;

/** The host name `host` names, as a `Host` header writes it, port and case aside. */
const hostnameOf = (host: string): string | undefined => URL.parse(`http://${host}`)?.hostname;

/**
 * The door of a request whose `Host` header is `host`: the guest door when the install has a guest
 * address on a host of its own and `host` names it, and the household's otherwise.
 */
export const doorOf = (host: string | undefined, addresses: Addresses): Door => {
  const household: Door = { kind: "household", baseUrl: addresses.mediaBaseUrl };

  return Option.match(addresses.guestUrl, {
    onNone: () => household,
    onSome: (guestUrl): Door => {
      const guest = new URL(guestUrl).hostname;

      return guest !== new URL(addresses.mediaBaseUrl).hostname &&
        host !== undefined &&
        hostnameOf(host) === guest
        ? { kind: "guest", baseUrl: guestUrl }
        : household;
    },
  });
};
