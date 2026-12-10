import { RuleTester } from "oxlint/plugins-dev";
import { describe, it } from "vitest";

import { redactedSecretConfigRule } from "./redacted-secret-config.ts";

RuleTester.describe = describe;
RuleTester.it = it;

const inMedia = (code: string) => ({ code, filename: "/repo/apps/media/src/media-config.ts" });

new RuleTester().run("redacted-secret-config", redactedSecretConfigRule, {
  valid: [
    inMedia(`const key = yield* Config.option(Config.Redacted("TMDB_API_KEY"));`),
    inMedia(`const keys = yield* Config.Redacted("LAR_TICKET_KEYS");`),
    inMedia(`const dir = yield* Config.NonEmptyString("DATA_DIR");`),
    inMedia(`const file = yield* Config.String("KEY_FILE");`),
    inMedia(`const layout = yield* Config.String("KEYBOARD_LAYOUT");`),
    inMedia(`const named = yield* Config.String(variable);`),
    inMedia(`const url = yield* Config.URL("LRCLIB_URL");`),
  ],
  invalid: [
    {
      ...inMedia(`const key = yield* Config.String("TMDB_API_KEY");`),
      errors: [{ messageId: "plain", data: { key: "TMDB_API_KEY" } }],
    },
    {
      ...inMedia(`const keys = yield* Config.option(Config.NonEmptyString("LAR_TICKET_KEYS"));`),
      errors: [{ messageId: "plain", data: { key: "LAR_TICKET_KEYS" } }],
    },
    {
      ...inMedia("const token = yield* Config.String(`GITHUB_TOKEN`);"),
      errors: [{ messageId: "plain", data: { key: "GITHUB_TOKEN" } }],
    },
    {
      ...inMedia(`const secret = yield* Config.NonEmptyString("SECRET");`),
      errors: [{ messageId: "plain", data: { key: "SECRET" } }],
    },
    {
      ...inMedia(`const password = yield* Config.String("ADMIN_PASSWORD");`),
      errors: [{ messageId: "plain", data: { key: "ADMIN_PASSWORD" } }],
    },
  ],
});
