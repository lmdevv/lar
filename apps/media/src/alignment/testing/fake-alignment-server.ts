import { Buffer } from "node:buffer";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { Effect, Predicate, type Scope } from "effect";

/** Captured HTTP request received by the local fake alignment server. */
export interface CapturedAlignmentRequest {
  readonly method: string;
  readonly path: string;
  readonly authorization: string | null;
  readonly contentType: string | null;
  readonly body: Buffer;
}

/** Response returned by a fake alignment server handler. */
export interface FakeAlignmentReply {
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body: string;
  readonly delayMs?: number;
}

/** Running local HTTP server implementing `/v1/audio/transcriptions`. */
export interface FakeAlignmentServer {
  readonly url: string;
  readonly requests: () => ReadonlyArray<CapturedAlignmentRequest>;
}

/** Starts a real local Node `http.createServer` implementing an alignment endpoint inside `Scope`. */
export const startFakeAlignmentServer = (
  handle: (request: CapturedAlignmentRequest) => FakeAlignmentReply,
): Effect.Effect<FakeAlignmentServer, never, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<{
          readonly server: ReturnType<typeof createServer>;
          readonly url: string;
          readonly captured: Array<CapturedAlignmentRequest>;
        }>((resolve, reject) => {
          const captured: Array<CapturedAlignmentRequest> = [];

          const server = createServer((req, res) => {
            const chunks: Array<Buffer> = [];

            req.on("data", (chunk: Buffer) => {
              chunks.push(chunk);
            });

            req.on("end", () => {
              const request: CapturedAlignmentRequest = {
                method: req.method ?? "GET",
                path: req.url ?? "/",
                authorization: req.headers.authorization ?? null,
                contentType: req.headers["content-type"] ?? null,
                body: Buffer.concat(chunks),
              };

              captured.push(request);
              const reply = handle(request);

              const send = (): void => {
                if (res.writableEnded || res.destroyed) return;
                res.writeHead(reply.status, {
                  "content-type": "application/json",
                  ...reply.headers,
                });
                res.end(reply.body);
              };

              if (reply.delayMs !== undefined && reply.delayMs > 0) {
                const timer = setTimeout(send, reply.delayMs);
                res.on("close", () => {
                  if (!res.writableEnded) clearTimeout(timer);
                });
              } else {
                send();
              }
            });
          });

          server.on("error", reject);
          server.listen(0, "127.0.0.1", () => {
            const address = server.address();

            if (address === null || Predicate.isString(address)) {
              reject(new Error("Expected TCP address"));

              return;
            }

            const info: AddressInfo = address;
            resolve({ server, url: `http://127.0.0.1:${String(info.port)}`, captured });
          });
        }),
    ),
    ({ server }) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            server.closeAllConnections();
            server.close(() => {
              resolve();
            });
          }),
      ),
  ).pipe(
    Effect.map(({ url, captured }) => ({
      url,
      requests: () => [...captured],
    })),
  );
