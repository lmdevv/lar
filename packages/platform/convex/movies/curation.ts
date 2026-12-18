import type { Handlers } from "../../commands/movies/collections";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader, DatabaseWriter } from "../_generated/server";
import { fail } from "../core/lib/errors";
import { inOrder } from "../core/lib/inOrder";
import { sha256Hex } from "../core/lib/sha256";
import { reachOf } from "../core/permissions/grants";
import type { Reach } from "../core/permissions/grants";
import { can } from "../core/permissions/policy";
import type { Principal } from "../core/permissions/policy";
import { budgetedViewer, titleItems } from "./access";
import { TITLE_GET, callBudget, settleRead } from "./reads";
import type { ReadBudget } from "./reads";
import { insertCollection, insertCollectionItem, patchCollection } from "./write";

type TitleId = Id<"titles">;

type Collection = Doc<"collections">;

/** A collection edit must fit in a single complete detail response. */
export const TITLE_LIMIT = 200;

/** Includes ordered membership because imports and purges can change it without touching the row. */
const revisionOf = (doc: Pick<Collection, "_id" | "updatedAt">, ids: readonly TitleId[]) =>
  sha256Hex(JSON.stringify([doc._id, doc.updatedAt, ids]));

/** Omit both the source ID and its keys when a pinned member is outside this view. */
export const visibleDetails = (
  doc: Pick<Collection, "_id" | "updatedAt" | "artworkTitleId" | "poster" | "backdrop">,
  ids: ReadonlyArray<TitleId>,
  access: { readonly editable: boolean; readonly memberCount: number },
) => {
  const source = doc.artworkTitleId ?? null;
  const visible = source === null || ids.includes(source);

  return {
    revision: access.editable && ids.length === access.memberCount ? revisionOf(doc, ids) : null,
    artworkTitleId: visible ? source : null,
    artwork: visible
      ? { poster: doc.poster, backdrop: doc.backdrop }
      : { poster: null, backdrop: null },
  };
};

/** Checks edit rights on the same library grants and title facts used to decide visibility. */
export const collectionViewer = (
  db: DatabaseReader,
  caller: Principal,
  reach: Reach,
  budget: ReadBudget,
) => {
  let editable = true;

  const seen = budgetedViewer(db, caller, reach, budget, (item) => {
    if (!can(caller, "edit", item).allowed) editable = false;
  });

  return { seen, editable: () => editable };
};

type Intent =
  | { readonly kind: "create"; readonly args: Parameters<Handlers["create"]>[1] }
  | { readonly kind: "edit" | "delete"; readonly args: Parameters<Handlers["edit"]>[1] };

const unavailable = () => fail("not_found", "Collection or title unavailable");

const checkMembers = async (db: DatabaseReader, caller: Principal, ids: readonly TitleId[]) => {
  const reach = await reachOf(db, caller);
  const budget = callBudget(reach);
  const itemFor = titleItems(db, reach, budget);

  const titles = await inOrder([...new Set(ids)], async (id) => {
    if (!budget.take(TITLE_GET))
      return fail("invalid_args", "Too many titles to check in one edit");

    const title = await db.get(id);
    settleRead(budget, TITLE_GET, [title]);

    if (title === null) return unavailable();
    const item = await itemFor(title);

    if (item === "hidden" || item === "spent") return unavailable();

    const decision = can(caller, "edit", item);

    if (!decision.allowed && decision.refusal === "hidden") return unavailable();

    return decision.allowed ? title : null;
  });

  return titles.map(
    (title) => title ?? fail("forbidden", "Editing requires edit access to every title"),
  );
};

/** Validates the entire change before any write, including when previewing or deleting a set. */
export const curate = async (db: DatabaseWriter, caller: Principal, intent: Intent) => {
  const { args } = intent;
  const doc = intent.kind === "create" ? null : await db.get(intent.args.collectionId);

  const members =
    doc === null
      ? []
      : await db
          .query("collectionItems")
          .withIndex("by_collection_position", (q) => q.eq("collectionId", doc._id))
          .take(TITLE_LIMIT + 1);

  const current = members.map((member) => member.titleId);

  if (
    intent.kind !== "create" &&
    (doc === null || current.length === 0 || current.length > TITLE_LIMIT)
  ) {
    return unavailable();
  }

  const titleIds = [...(args.titleIds ?? current)];

  if (
    titleIds.length < 1 ||
    titleIds.length > TITLE_LIMIT ||
    new Set(titleIds).size !== titleIds.length
  ) {
    return fail("invalid_args", "Choose 1 to 200 distinct titles");
  }

  const titles = await checkMembers(db, caller, [...current, ...titleIds]);

  if (
    intent.kind !== "create" &&
    doc !== null &&
    intent.args.revision !== revisionOf(doc, current)
  ) {
    return fail("conflict", "The collection changed. Reopen it and try again.");
  }

  const dryRun = args.dryRun === true;
  const name = (args.name ?? doc?.name ?? "").trim();

  const text = args.overview === undefined ? doc?.overview : args.overview?.trim();
  const overview = text === "" ? null : (text ?? null);

  if (
    intent.kind !== "delete" &&
    (name === "" || name.length > 200 || (overview?.length ?? 0) > 2000)
  ) {
    return fail(
      "invalid_args",
      "Enter a name of 1–200 characters and an overview of up to 2,000 characters",
    );
  }

  const artworkTitleId =
    args.artworkTitleId === undefined ? (doc?.artworkTitleId ?? undefined) : args.artworkTitleId;

  const art = titles.find((title) => title._id === artworkTitleId && titleIds.includes(title._id));

  if (args.artworkTitleId !== undefined && args.artworkTitleId !== null && art === undefined)
    return fail("invalid_args", "Choose artwork from a collection member");

  const plan = { collectionId: doc?._id ?? null, name, titleIds, dryRun };

  if (dryRun) return plan;

  const now = Math.max(Date.now(), (doc?.updatedAt ?? 0) + 1);

  const replaceMembers =
    intent.kind === "delete" || doc?.curated !== true || args.titleIds !== undefined;

  if (replaceMembers) await Promise.all(members.map(async (member) => db.delete(member._id)));

  if (intent.kind === "delete" && doc !== null) {
    if (doc.sourceKey === null) await db.delete(doc._id);
    else
      await patchCollection(db, doc, {
        curated: true,
        updatedAt: now,
        artworkTitleId: null,
        poster: null,
        backdrop: null,
        overview: null,
      });

    return plan;
  }

  const keepArt =
    artworkTitleId === (doc?.artworkTitleId ?? undefined) &&
    (artworkTitleId === undefined || art !== undefined);

  const fields = {
    curated: true,
    name,
    overview,
    sortKey: name.toLowerCase(),
    updatedAt: now,
    artworkTitleId: art?._id ?? null,
    poster: keepArt ? (doc?.poster ?? null) : (art?.artwork.poster ?? null),
    backdrop: keepArt ? (doc?.backdrop ?? null) : (art?.artwork.backdrop ?? null),
  };

  const collectionId =
    doc === null
      ? await insertCollection(db, { ...fields, createdAt: now, sourceKey: null })
      : (await patchCollection(db, doc, fields))._id;

  if (replaceMembers)
    await Promise.all(
      titleIds.map(async (titleId, position) =>
        insertCollectionItem(db, { collectionId, titleId, position, source: "manual" }),
      ),
    );

  return { ...plan, collectionId };
};
