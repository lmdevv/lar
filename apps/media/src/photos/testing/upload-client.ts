/** A client of the upload routes that a test holds in its hand, to stop, cut, and double it. */
import { request } from "node:http";
import type { ClientRequest, IncomingHttpHeaders, OutgoingHttpHeaders } from "node:http";

/** An answer to a request, with its JSON body, or null for one of another kind or without any. */
interface Answer {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly body: unknown;
}

/** A request on its way. */
export interface Sending {
  readonly to: ClientRequest;
  /** The informational answers so far. */
  readonly told: ReadonlyArray<{ readonly status: number; readonly headers: IncomingHttpHeaders }>;
  /** The answer, or null when the connection closed without one. */
  readonly answer: Promise<Answer | null>;
}

/** Begins a request on a connection of its own; the test writes its body to `to`. */
export const beginRequest = (
  method: "POST" | "PATCH" | "HEAD" | "GET",
  url: string,
  headers: OutgoingHttpHeaders,
): Sending => {
  const to = request(url, { method, agent: false, headers });
  const told: Array<Sending["told"][number]> = [];

  to.on("information", ({ statusCode, headers: said }) => {
    told.push({ status: statusCode, headers: said });
  });

  const answer = new Promise<Answer | null>((resolve) => {
    to.on("error", () => {
      resolve(null);
    });
    to.on("response", (response) => {
      const parts: Array<Buffer> = [];

      response.on("data", (part: Buffer) => parts.push(part));
      response.on("error", () => {
        resolve(null);
      });
      response.on("end", () => {
        const text = Buffer.concat(parts).toString("utf8");
        const isJson = response.headers["content-type"]?.startsWith("application/json") === true;
        const body: unknown = isJson && text !== "" ? JSON.parse(text) : null;

        resolve({ status: response.statusCode ?? 0, headers: response.headers, body });
      });
    });
  });

  return { to, told, answer };
};

/** What a client of a version of the IETF's draft says of a request that ends the file. */
export const draftHeaders = (
  length: number,
  { version = "6", offset }: { readonly version?: string; readonly offset?: number } = {},
): OutgoingHttpHeaders => {
  const headers: OutgoingHttpHeaders = {
    "content-length": String(length),
    "upload-draft-interop-version": version,
  };

  if (version === "3") headers["upload-incomplete"] = "?0";
  else headers["upload-complete"] = "?1";

  if (offset !== undefined) headers["upload-offset"] = String(offset);

  return headers;
};
