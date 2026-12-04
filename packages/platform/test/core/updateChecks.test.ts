import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import { api } from "../../convex/_generated/api";
import { member } from "../devices";
import { runServer, runServerAs } from "../service";
import { refusal } from "../sign-in";
import { coreStackFromEnvFile } from "../stack-env";

const stack = coreStackFromEnvFile();

const DAY = 24 * 60 * 60 * 1000;

describe.skipIf(stack === undefined)("update checks", { timeout: 60_000 }, () => {
  it("show an admin the release the media server found, hide it while off, and refuse a member", async () => {
    if (stack === undefined) return;
    const admin = await member(stack, "updates-admin", "admin");
    const person = await member(stack, "updates-member");
    const checkedAt = Date.now();

    const found = {
      release: "0.11.1",
      install: "docker" as const,
      allowed: true,
      available: "0.12.0",
      checkedAt,
      nextAt: checkedAt + DAY,
    };

    const configure = (enabled: boolean) =>
      admin.signedIn.client.mutation(api.core.server.updates.configure, { enabled });

    const status = () => admin.signedIn.client.query(api.core.server.updates.status, {});

    const state = () => runServer(stack, api.core.updateChecks.state, {}, Schema.Unknown);

    await configure(true);
    await runServer(stack, api.core.updateChecks.record, found, Schema.Null);

    expect(await state()).toEqual({ enabled: true, row: found });
    expect(await status()).toEqual({
      enabled: true,
      server: { allowed: true, install: "docker", available: "0.12.0", checkedAt },
    });

    await configure(false);

    expect(await status()).toEqual({
      enabled: false,
      server: { allowed: true, install: "docker", available: null, checkedAt },
    });
    expect(await state()).toEqual({ enabled: false, row: found });

    await configure(true);
    await runServer(stack, api.core.updateChecks.record, { ...found, allowed: false }, Schema.Null);

    expect(await status()).toEqual({
      enabled: true,
      server: { allowed: false, install: "docker", available: null, checkedAt },
    });

    expect(await refusal(person.signedIn.client.query(api.core.server.updates.status, {}))).toBe(
      "forbidden",
    );
    expect(
      await refusal(
        person.signedIn.client.mutation(api.core.server.updates.configure, { enabled: false }),
      ),
    ).toBe("forbidden");
    expect(
      await refusal(
        runServerAs(stack, person.signedIn, api.core.updateChecks.record, found, Schema.Null),
      ),
    ).toBe("forbidden");
    expect(
      await refusal(
        runServerAs(stack, admin.signedIn, api.core.updateChecks.state, {}, Schema.Unknown),
      ),
    ).toBe("forbidden");

    const refusals = await Promise.all(
      [
        { ...found, release: "" },
        { ...found, release: "0".repeat(65) },
        { ...found, available: "" },
        { ...found, available: "0".repeat(65) },
        { ...found, nextAt: -1 },
        { ...found, checkedAt: -5 },
      ].map((refused) =>
        refusal(runServer(stack, api.core.updateChecks.record, refused, Schema.Null)),
      ),
    );

    expect(refusals).toEqual(Array.from({ length: 6 }, () => "invalid_args"));

    await runServer(stack, api.core.updateChecks.record, found, Schema.Null);
    expect(await state()).toEqual({ enabled: true, row: found });
  });
});
