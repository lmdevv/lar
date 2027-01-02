import { Brand, Schema } from "effect";

import type { Library } from "./types";

/** A library's ID on the core, as its commands take it. */
export type LibraryId = Library["libraryId"];

/** Reads a `$libraryId` route parameter; the core checks every ID it is sent. */
export const asLibraryId = Brand.nominal<LibraryId>();

/** An import's ID on the core, as `movies.imports.get` takes it. */
export const ImportRunId = Schema.NonEmptyString.pipe(Schema.brand("Id<imports>"));

export type ImportRunId = typeof ImportRunId.Type;
