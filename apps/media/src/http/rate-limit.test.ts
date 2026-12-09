import { assert, describe, it } from "@effect/vitest";
import { Option } from "effect";

import { clientAddress, limitRequest, makeLimiter, makeRefundedDoors } from "./rate-limit.ts";

const budget = { burst: 3, perSecond: 2 };

const proxy = Option.some("127.0.0.1");

const artwork = (
  peer: Option.Option<string>,
  forwardedFor?: string,
  at: "household" | "guest" = "household",
) => ({
  pathname: "/artwork/poster.jpg",
  peer,
  forwardedFor,
  at,
});

const health = (peer: Option.Option<string>, forwardedFor?: string) => ({
  pathname: "/api/health",
  peer,
  forwardedFor,
  at: "household" as const,
});

const refusedOf = (results: ReadonlyArray<Option.Option<number>>) =>
  results.filter(Option.isSome).length;

describe("rate limit", () => {
  it("allows a burst, refuses beyond it, and refills over time", () => {
    const take = makeLimiter();

    assert.deepStrictEqual(
      [0, 0, 0].map((now) => Option.isNone(take([["a", budget]], now))),
      [true, true, true],
    );
    assert.deepStrictEqual(take([["a", budget]], 0), Option.some(1));

    assert.isTrue(Option.isNone(take([["b", budget]], 0)));

    assert.isTrue(Option.isNone(take([["a", budget]], 500)));
    assert.isTrue(Option.isSome(take([["a", budget]], 500)));

    const after = [60_000, 60_000, 60_000, 60_000].map((now) =>
      Option.isNone(take([["a", budget]], now)),
    );

    assert.deepStrictEqual(after, [true, true, true, false]);
  });

  it("forgets the least recently used address when full, never a busy one", () => {
    const take = makeLimiter(3);

    for (let index = 0; index < 3; index += 1) take([["busy", budget]], 0);

    for (let index = 0; index < 100; index += 1) {
      take([[`new-${index}`, budget]], 0);
      assert.isTrue(Option.isSome(take([["busy", budget]], 0)));
    }
  });

  it("takes from every bucket or from none", () => {
    const take = makeLimiter();
    const roomy = { burst: 10, perSecond: 1 };

    for (let index = 0; index < 3; index += 1) take([["account", budget]], 0);

    assert.isTrue(
      Option.isSome(
        take(
          [
            ["session", roomy],
            ["account", budget],
          ],
          0,
          5,
        ),
      ),
    );
    assert.isTrue(Option.isNone(take([["session", roomy]], 0, 10)));
  });

  describe("behind the proxy", () => {
    it("gives each client behind the proxy its own bucket", () => {
      const take = makeLimiter();

      const first = Array.from({ length: 700 }, () =>
        limitRequest(take, artwork(proxy, "192.168.1.20"), 0),
      );

      const second = limitRequest(take, artwork(proxy, "192.168.1.21"), 0);

      assert.strictEqual(refusedOf(first), 100);
      assert.isTrue(Option.isNone(second));
    });

    it("takes the address the proxy appended, not one the client sent", () => {
      const take = makeLimiter();

      const spoofing = Array.from({ length: 700 }, (_, index) =>
        limitRequest(take, artwork(proxy, `10.0.0.${index % 250}, 192.168.1.20`), 0),
      );

      assert.strictEqual(refusedOf(spoofing), 100);
    });

    it("ignores X-Forwarded-For from a peer that is not the proxy", () => {
      const take = makeLimiter();
      const remote = Option.some("192.168.1.30");

      const spoofing = Array.from({ length: 700 }, (_, index) =>
        limitRequest(take, artwork(remote, `10.0.0.${index % 250}`), 0),
      );

      assert.strictEqual(refusedOf(spoofing), 100);
      assert.isTrue(Option.isSome(limitRequest(take, artwork(remote, "127.0.0.1"), 0)));
    });

    it("limits an outer proxy on loopback, which Caddy names as 127.0.0.1", () => {
      const take = makeLimiter();

      const throughOuterProxy = Array.from({ length: 700 }, () =>
        limitRequest(take, artwork(proxy, "127.0.0.1"), 0),
      );

      assert.strictEqual(refusedOf(throughOuterProxy), 100);
    });

    it("never refuses the health check, which calls the service directly", () => {
      const take = makeLimiter();

      for (let index = 0; index < 100; index += 1) {
        limitRequest(take, health(proxy, "127.0.0.1"), 0);
      }

      const checks = [
        limitRequest(take, health(Option.some("::ffff:127.0.0.1")), 0),
        limitRequest(take, health(Option.some("::1")), 0),
        ...Array.from({ length: 200 }, () => limitRequest(take, health(proxy), 0)),
      ];

      assert.strictEqual(refusedOf(checks), 0);
      assert.isTrue(Option.isSome(limitRequest(take, health(proxy, "127.0.0.1"), 0)));
    });
  });

  it("resolves the client from the proxy's last X-Forwarded-For entry, and only from loopback", () => {
    assert.strictEqual(clientAddress(proxy, "203.0.113.9"), "203.0.113.9");
    assert.strictEqual(clientAddress(proxy, "127.0.0.1, 203.0.113.9"), "203.0.113.9");
    assert.strictEqual(clientAddress(proxy, undefined), "127.0.0.1");
    assert.strictEqual(clientAddress(Option.some("::1"), "203.0.113.9"), "203.0.113.9");
    assert.strictEqual(clientAddress(Option.some("192.168.1.30"), "127.0.0.1"), "192.168.1.30");
    assert.strictEqual(clientAddress(Option.none(), "127.0.0.1"), "unknown");
    assert.strictEqual(clientAddress(proxy, "::ffff:203.0.113.9"), "203.0.113.9");
    assert.strictEqual(
      clientAddress(Option.some("::ffff:127.0.0.1"), "2001:DB8::0001"),
      "2001:db8::1",
    );
    assert.strictEqual(clientAddress(Option.some("::FFFF:CB00:7109"), undefined), "203.0.113.9");
    assert.strictEqual(clientAddress(Option.some("fe80::1%eth0"), "203.0.113.9"), "fe80::1");
  });

  it("keeps one sign-in bucket per address, with the contract's budget", () => {
    const { take } = makeRefundedDoors();

    const burst = Array.from(
      { length: 11 },
      () => take("signIn", "household", "203.0.113.9", 0).admitted,
    );

    assert.deepStrictEqual(burst, [...Array.from({ length: 10 }, () => true), false]);
    assert.isTrue(take("signIn", "household", "203.0.113.10", 0).admitted);
    assert.isTrue(take("public", "household", "203.0.113.9", 0).admitted);
    assert.isTrue(take("signIn", "household", "203.0.113.9", 5000).admitted);
  });

  it("gives back a call that worked, so only failures spend the budget", () => {
    const doors = makeRefundedDoors();

    for (let call = 0; call < 20; call += 1) {
      assert.isTrue(doors.take("signIn", "household", "203.0.113.9", 0).admitted);
      doors.giveBack("signIn", "household", "203.0.113.9");
    }

    assert.isTrue(doors.take("signIn", "household", "203.0.113.9", 0).admitted);
  });

  it("keeps each install door's budgets apart, so the guest door never spends the household's", () => {
    const { take } = makeRefundedDoors();

    const atGuest = Array.from(
      { length: 11 },
      () => take("signIn", "guest", "203.0.113.9", 0).admitted,
    );

    assert.deepStrictEqual(atGuest, [...Array.from({ length: 10 }, () => true), false]);
    assert.isTrue(take("signIn", "household", "203.0.113.9", 0).admitted);

    const limiter = makeLimiter();

    const guestArtwork = Array.from({ length: 601 }, () =>
      limitRequest(limiter, artwork(proxy, "203.0.113.9", "guest"), 0),
    );

    assert.strictEqual(refusedOf(guestArtwork), 1);
    assert.isTrue(Option.isNone(limitRequest(limiter, artwork(proxy, "203.0.113.9"), 0)));
  });

  it("counts every address of one IPv6 /64 against one budget, and another /64 apart", () => {
    const { take } = makeRefundedDoors();

    const burst = Array.from(
      { length: 11 },
      (_, host) => take("signIn", "household", `2001:db8:1:2::${host.toString(16)}`, 0).admitted,
    );

    assert.deepStrictEqual(burst, [...Array.from({ length: 10 }, () => true), false]);
    assert.isFalse(take("signIn", "household", "2001:db8:1:2:ffff:ffff:ffff:ffff", 0).admitted);
    assert.isTrue(take("signIn", "household", "2001:db8:1:3::1", 0).admitted);
  });

  it("limits an unauthenticated route per IPv6 /64, not per address", () => {
    const take = makeLimiter();

    const answers = Array.from({ length: 61 }, (_, host) =>
      limitRequest(
        take,
        {
          pathname: "/api/health",
          peer: Option.some("127.0.0.1"),
          forwardedFor: `2001:db8:5:6::${host.toString(16)}`,
          at: "household",
        },
        0,
      ),
    );

    assert.isTrue(Option.isSome(answers.at(-1) ?? Option.none()));
  });
});
