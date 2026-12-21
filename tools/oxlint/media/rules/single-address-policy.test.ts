import { RuleTester } from "oxlint/plugins-dev";
import { describe, it } from "vitest";

import { singleAddressPolicyRule } from "./single-address-policy.ts";

RuleTester.describe = describe;
RuleTester.it = it;

const shared = "/repo/apps/media/src/http/public-address.ts";
const directory = "/repo/apps/media/src/music/radio-directory/network.ts";

new RuleTester().run("single-address-policy", singleAddressPolicyRule, {
  valid: [
    { code: `import { BlockList } from "node:net"; const special = new BlockList();`, filename: shared },
    {
      code: `import { isPublicAddress } from "../../http/public-address.ts"; isPublicAddress(record);`,
      filename: directory,
    },
    { code: `import { BlockList } from "./local.ts"; new BlockList();`, filename: directory },
    { code: `import { isIP } from "node:net"; isIP(host);`, filename: directory },
  ],
  invalid: [
    {
      // The copy in radio-directory/network.ts that missed Azure's 168.63.129.16.
      code: `import { BlockList, isIP } from "node:net"; const reserved = new BlockList(); reserved.addSubnet("10.0.0.0", 8);`,
      filename: directory,
      errors: [{ messageId: "duplicate" }],
    },
    {
      code: `import { BlockList as Addresses } from "net"; const reserved = new Addresses();`,
      filename: directory,
      errors: [{ messageId: "duplicate" }],
    },
    {
      code: `import * as net from "node:net"; const reserved = new net.BlockList();`,
      filename: directory,
      errors: [{ messageId: "duplicate" }],
    },
    {
      code: `import net from "net"; const reserved = new net.BlockList();`,
      filename: directory,
      errors: [{ messageId: "duplicate" }],
    },
  ],
});
