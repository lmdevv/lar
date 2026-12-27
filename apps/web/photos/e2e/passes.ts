import { TICKET_KEYS_SETTING, loadTicketKeyRing } from "@lar-media/contracts/ticket";
import type { SessionPrincipal, TicketKeyRing } from "@lar-media/contracts/ticket";
import type { Page } from "@playwright/test";

import type { StackEnv } from "./stack-env";

const PASS = /"ticket":"(?<ticket>t1[^"]+)"/u;

const passKeysOf = async (stack: StackEnv): Promise<TicketKeyRing> => {
  const ring = await loadTicketKeyRing(stack.mediaEnv[TICKET_KEYS_SETTING] ?? "");

  if (!ring.ok) throw ring.error;

  return ring.value;
};

/** Whose pass a ticket is: the check of one tells who it names before it says whether it holds. */
const principalOf = async (
  keys: TicketKeyRing,
  userId: string,
  ticket: string,
): Promise<SessionPrincipal> => {
  const named: Array<SessionPrincipal> = [];

  const admission = await keys.admit(
    {
      ticket,
      route: { purposes: ["image"], resource: { kind: "photos", id: userId } },
      readSession: (principal) => {
        named.push(principal);

        return Promise.resolve("live");
      },
    },
    Date.now(),
  );

  if (!admission.ok) throw admission.error;

  const [principal] = named;

  if (principal === undefined) throw new Error("The pass names no session");

  return principal;
};

/**
 * Gives the page passes that end after `lifetimeMs`, signed with the stack's own keys, in place of
 * the first `count` it asks for. The page is told they last as long as the ones they stand for, as
 * when its clock is wrong, so it finds out from the media server's refusal.
 */
export const shortenPasses = async (
  page: Page,
  stack: StackEnv,
  userId: string,
  { count, lifetimeMs }: { readonly count: number; readonly lifetimeMs: number },
): Promise<void> => {
  const keys = await passKeysOf(stack);
  let left = count;

  const shortened = async (message: string): Promise<string> => {
    const ticket = PASS.exec(message)?.groups?.["ticket"];

    if (ticket === undefined || left === 0) return message;

    left -= 1;

    const short = await keys.issuePersonal({
      principal: await principalOf(keys, userId, ticket),
      resource: { kind: "photos", id: userId },
      purpose: "image",
      now: Date.now(),
      lifetimeMs,
    });

    if (!short.ok) throw short.error;

    return message.replace(ticket, short.value.ticket);
  };

  await page.routeWebSocket("**/sync", (route) => {
    const server = route.connectToServer();
    let sent = Promise.resolve();

    route.onMessage((message) => server.send(message));

    server.onMessage((message) => {
      // One after another, as the server sent them.
      sent = sent.then(async () => route.send(await shortened(message.toString())));
    });
  });
};
