import { RuleTester } from "oxlint/plugins-dev";
import { describe, it } from "vitest";

import { noPreloadCurrentSessionRule } from "./no-preload-current-session.ts";

RuleTester.describe = describe;
RuleTester.it = it;

const inWeb = (code: string) => ({
  code,
  filename: "/repo/apps/web/account/src/routes/_you.settings.tsx",
});

new RuleTester().run("no-preload-current-session", noPreloadCurrentSessionRule, {
  valid: [
    inWeb(`const me = platform.core.auth.sessions.current.watch().getSnapshot();`),
    inWeb(`const me = usePlatformQuery(platform.core.auth.sessions.current);`),
    inWeb(`void platform.core.settings.get.preload();`),
    inWeb(`await platform.core.restrictions.get.preload({ userId: me.data.userId });`),
    inWeb(`await platform.core.auth.sessions.list.preload();`),
    inWeb(`const me = await platform.core.auth.sessions.current();`),
  ],
  invalid: [
    {
      ...inWeb(`void platform.core.auth.sessions.current.preload();`),
      errors: [{ messageId: "noPreload" }],
    },
    {
      ...inWeb(`await platform.core.auth.sessions.current.preload();`),
      errors: [{ messageId: "noPreload" }],
    },
    {
      ...inWeb(`const sessions = platform.core.auth.sessions; void sessions.current.preload();`),
      errors: [{ messageId: "noPreload" }],
    },
    {
      ...inWeb(`const { current } = platform.core.auth.sessions; await current.preload();`),
      errors: [{ messageId: "noPreload" }],
    },
    {
      ...inWeb(`const { preload } = platform.core.auth.sessions.current; void preload();`),
      errors: [{ messageId: "noPreload" }],
    },
    {
      ...inWeb(`const query = platform.core.auth.sessions.current; void query.preload();`),
      errors: [{ messageId: "noPreload" }],
    },
  ],
});
