import { register } from "../../commands/photos/vault";
import { bytesIn, vaultOf } from "./write";

export const { get } = register({
  get: async (ctx, _args, caller) => {
    const vault = await vaultOf(ctx.db, caller.userId);

    return vault === null ? null : { id: vault._id, bytes: await bytesIn(ctx.db, vault._id) };
  },
});
