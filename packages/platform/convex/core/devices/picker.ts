import { register } from "../../../commands/core/devices/picker";
import { fail } from "../lib/errors";
import { isKid, isSuspended, lockOf } from "../permissions/policy";
import type { Lock, PersonDoc } from "../permissions/policy";
import { currentApproval } from "./approvals";
import { NO_DEVICE, deviceOfCode, holderOf, listedPeople, tileOf } from "./facts";
import { signedInOn } from "./registry";
import { codeStateOn } from "./unlockCodes";

const lockView = (lock: Lock) =>
  lock.state === "open"
    ? { state: "open" as const }
    : { state: "locked" as const, because: [...lock.because], opensWith: lock.opensWith };

const byUsername = (left: PersonDoc, right: PersonDoc): number =>
  left.usernameKey < right.usernameKey ? -1 : Number(left.usernameKey > right.usernameKey);

export const { show } = register({
  show: async (ctx, { device: code }) => {
    const device = (await deviceOfCode(ctx.db, code)) ?? fail("not_found", NO_DEVICE);
    const now = Date.now();

    if (device.mode === "personal") {
      const people = new Map(
        (await signedInOn(ctx.db, device, now)).map(({ person }) => [person._id, person]),
      );

      return {
        deviceId: device._id,
        name: device.name,
        mode: device.mode,
        tiles: [...people.values()]
          .toSorted(byUsername)
          .map((person) => ({ userId: person._id, username: person.username })),
      };
    }

    const listed = await listedPeople(ctx.db);
    const active = listed.filter((person) => !isSuspended(person));
    const holder = holderOf(device, listed);

    const [codes, approval] = await Promise.all([
      Promise.all(active.map((person) => codeStateOn(ctx.db, device._id, person._id))),
      currentApproval(ctx.db, device._id, now),
    ]);

    return {
      deviceId: device._id,
      name: device.name,
      mode: device.mode,
      holder,
      tiles: active.map((person, index) => ({
        userId: person._id,
        username: person.username,
        kid: isKid(person),
        code: codes[index] ?? "none",
        lock: lockView(lockOf(tileOf(person, listed, holder, null))),
      })),
      approval:
        approval === null
          ? null
          : {
              approvalId: approval._id,
              intent: approval.intent,
              userId: approval.userId,
              state: approval.state,
              expiresAt: approval.expiresAt,
            },
    };
  },
});
