import { describe, expect, it } from "vitest";

import { domainItem, itemTypes } from "../../../commands/access";

describe("typed item references", () => {
  it("accept on the wire exactly the item types each domain lists", () => {
    const accepted = domainItem.members.flatMap((pair) =>
      pair.fields.ref.members.map(
        (ref) => `${pair.fields.domain.value} ${ref.fields.type.value} ${ref.fields.id.tableName}`,
      ),
    );

    const listed = Object.entries(itemTypes).map(
      ([type, entry]) => `${entry.domain} ${type} ${entry.table}`,
    );

    expect(new Set(accepted)).toEqual(new Set(listed));
    expect(accepted).toHaveLength(listed.length);
  });
});
