/** Starts the servers the tests talk to, each on a free port. */
import type { Server } from "node:net";

import { Schema } from "effect";

const Listening = Schema.Struct({ port: Schema.Int });

/** Starts `server` on a free TCP port of `host` and answers the port. */
export const listenOnFreePort = (server: Server, host: string): Promise<number> =>
  new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => {
      resolve(Schema.decodeUnknownSync(Listening)(server.address()).port);
    });
  });
