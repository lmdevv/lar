import { register } from "../../commands/photos/vault";
import { callerUser } from "../core/auth/caller";
import { roomOf } from "./room";
import { bytesIn, vaultOf } from "./write";

export const { get, storage } = register({
  get: async (ctx, _args, caller) => {
    const vault = await vaultOf(ctx.db, caller.userId);

    return vault === null ? null : { id: vault._id, bytes: await bytesIn(ctx.db, vault._id) };
  },
  storage: async (ctx, _args, caller) => roomOf(ctx.db, await callerUser(ctx, caller)),
});
