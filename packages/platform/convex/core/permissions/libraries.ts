import type { Level } from "../../../commands/access";
import type { ContentDomain } from "../../../commands/scopes";
import type { Doc } from "../../_generated/dataModel";
import type { DatabaseReader } from "../../_generated/server";
import { readsOf } from "../../movies/reads";
import type { ReadBudget } from "../../movies/reads";
import { PAGE_ROWS_MAX } from "../lib/paginate";
import { visiblePage } from "./grants";
import type { ItemGate, Reach } from "./grants";
import { can, itemOf, resourceOf } from "./policy";
import type { ContentAction, Principal } from "./policy";

/**
 * The gate `caller` decides the items of `library` through for `action`, or null for a library of
 * another kind than `kind` or one they may not act on.
 */
export const libraryGate = (
  kind: ContentDomain,
  caller: Principal,
  action: ContentAction,
  library: Doc<"libraries">,
  level: Level | null,
): ItemGate | null =>
  library.kind !== kind ||
  level === null ||
  !can(caller, action, resourceOf("library", library, level)).allowed
    ? null
    : {
        library,
        level,
        admits: (facts) => can(caller, action, itemOf(library, level, facts)).allowed,
      };

/** The libraries a walk found, and whether it reached the last library shared. */
export interface Walked {
  readonly gates: ReadonlyArray<ItemGate>;
  readonly complete: boolean;
  /** Where a walk that stopped short goes on from; null when complete. */
  readonly cursor: string | null;
}

const walkFrom = async (
  db: DatabaseReader,
  reach: Reach,
  kind: ContentDomain,
  budget: ReadBudget,
  cursor: string | null,
  found: ReadonlyArray<ItemGate>,
): Promise<Walked> => {
  const groups = reach.groups.length;
  const keys = reach.direct.length + groups;
  const room = budget.left();
  const fits = Math.floor((PAGE_ROWS_MAX - groups - keys) / (keys + 1));
  const documents = Math.min(room.documents, Math.floor(room.bytes / readsOf(0, 1).bytes));

  // Every grant key's range may return each row of the page and one more, and each row is read.
  const rows = Math.min(
    fits,
    room.ranges - 1 - keys,
    Math.floor((documents - groups) / (keys + 1)) - 1,
  );

  const step = readsOf(1 + keys + rows, groups + keys * (rows + 1) + rows);

  if (keys === 0 || rows < 1 || !budget.take(step)) {
    return keys === 0
      ? { gates: found, complete: true, cursor: null }
      : { gates: found, complete: false, cursor };
  }

  const page = await visiblePage({ db }, reach.principal, "library", { numItems: rows, cursor });

  const gates = [
    ...found,
    ...page.page.flatMap(({ doc, level }) => {
      const gate = libraryGate(kind, reach.principal, "view", doc, level);

      return gate === null ? [] : [gate];
    }),
  ];

  return page.isDone
    ? { gates, complete: true, cursor: null }
    : walkFrom(db, reach, kind, budget, page.continueCursor, gates);
};

/**
 * Every library of `kind` shared with the caller of `reach` that they may view, in id order, each
 * with the gate `can()` decides its items through (ADR 0005), from `cursor` where an earlier walk
 * stopped. It pages the caller's grants with `visiblePage`, as many rows a step as `visiblePage`'s
 * own sizing and `budget` allow, so libraries of other kinds never push one out, and stops at the
 * last library or when `budget` cannot pay for another step, and says which.
 */
export const walkLibraries = (
  db: DatabaseReader,
  reach: Reach,
  kind: ContentDomain,
  budget: ReadBudget,
  cursor: string | null = null,
): Promise<Walked> => walkFrom(db, reach, kind, budget, cursor, []);
