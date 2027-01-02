import { displayHost } from "@lar-media/mobile-core/server";

export const resetLink = (server: string, code: string): string => `${server}/reset#${code}`;

/** The server's address as people read it, without the scheme: `music.example`. */
export const hostOf = (server: string): string => displayHost(server);
