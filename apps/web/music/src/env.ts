import { webAddresses } from "@lar-media/ui/lib/web-addresses";

const addresses = webAddresses(import.meta.env);

/** Where artwork and media requests go. */
export const MEDIA_BASE_URL = addresses.media;

/** The core deployment this client talks to, the same one the account client at `/` uses. */
export const PLATFORM_URL = addresses.platform;

/** Where this client signs in. */
export const SIGN_IN_URL = addresses.signIn;
