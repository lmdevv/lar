import type { Page, WebSocketRoute } from "@playwright/test";
import { Schema } from "effect";

const Modification = Schema.StructWithRest(
  Schema.Struct({ queryId: Schema.Int, udfPath: Schema.optionalKey(Schema.String) }),
  [Schema.Record(Schema.String, Schema.Json)],
);

/** What the page asks of the core or hears from it, as far as queries go. */
const Message = Schema.StructWithRest(
  Schema.Struct({ modifications: Schema.optionalKey(Schema.Array(Modification)) }),
  [Schema.Record(Schema.String, Schema.Json)],
);

const parse = Schema.decodeUnknownSync(Schema.fromJsonString(Message));

/** A query that the core fails to answer for as long as a test says. */
interface Failing {
  /** Fails it from now on. The page asks for it anew, as after a dropped connection. */
  readonly begin: () => Promise<void>;
  /** Has the core answer the next time it is asked, or has something new to say. */
  readonly end: () => void;
  /** Keeps its answers from the page from now on, while those to all else come. */
  readonly withhold: () => void;
}

/** Stands between a page and the core, for its query at `udfPath`. Call it before the page opens. */
export const failQuery = async (page: Page, udfPath: string): Promise<Failing> => {
  const asked = new Set<number>();
  let close: WebSocketRoute["close"] | null = null;
  let isFailing = false;
  let isWithheld = false;

  await page.routeWebSocket("**/sync", (route) => {
    const core = route.connectToServer();

    close = route.close.bind(route);
    asked.clear();
    route.onMessage((message) => {
      for (const each of parse(String(message)).modifications ?? []) {
        if (each.udfPath === udfPath) asked.add(each.queryId);
      }

      core.send(message);
    });
    core.onMessage((message) => {
      const said = parse(String(message));

      if (!(isFailing || isWithheld) || said.modifications === undefined) {
        route.send(message);

        return;
      }

      const heard = said.modifications.filter(({ queryId }) => !(isWithheld && asked.has(queryId)));

      const modifications = heard.map((each) =>
        asked.has(each.queryId)
          ? {
              type: "QueryFailed",
              queryId: each.queryId,
              errorMessage: "Server Error",
              logLines: [],
              journal: null,
            }
          : each,
      );

      route.send(JSON.stringify({ ...said, modifications }));
    });
  });

  return {
    begin: async () => {
      isFailing = true;
      await close?.({ code: 1001 });
    },
    end: () => {
      isFailing = false;
      isWithheld = false;
    },
    withhold: () => {
      isWithheld = true;
    },
  };
};
