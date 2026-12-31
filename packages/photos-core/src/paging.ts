/**
 * What the lists ask of a client's paged queries. Each client has a store of its own that joins a
 * query's pages: `pagedStore` from `@lar-media/ui/lib/pages` on the web, or from
 * `@lar-media/mobile-core/pages` on iOS, which can't import `@lar-media/ui`.
 */
import type { QueryState } from "@lar-media/sdk/react";

import type { DescribeFailure } from "./failure";

/** The `paginationOpts` of a paginated core query. */
export interface PageOpts extends PageSpan {
  readonly numItems: number;
}

/** Where a page starts, and where it ends once the page after it is loaded. */
export interface PageSpan {
  readonly cursor: string | null;
  readonly endCursor?: string;
}

/** One page of a paginated core query's result. */
export interface PageOf<Row> {
  readonly page: ReadonlyArray<Row>;
  readonly isDone: boolean;
  readonly continueCursor: string;
  readonly splitCursor?: string | null;
  readonly pageStatus?: "SplitRecommended" | "SplitRequired" | null;
}

/** A followed query, as a core query's `watch` returns it. */
export interface Watch<A> {
  readonly subscribe: (onChange: () => void) => () => void;
  readonly getSnapshot: () => QueryState<A>;
}

/** A paginated core query, such as `platform.photos.albums.items`. */
export interface PagedQuery<Args, Row> {
  readonly watch: (args: Args) => Watch<PageOf<Row>>;
}

/** Trouble with a page, in the client's words, and what loads it again. */
export interface PageTrouble {
  readonly message: string;
  readonly retry: () => void;
}

/** What follows the rows loaded so far. */
type Next =
  | { readonly kind: "done" }
  | { readonly kind: "more"; readonly load: () => void }
  | { readonly kind: "loading" }
  | ({ readonly kind: "failed" } & PageTrouble);

/** A list's pages as the client's store joins them, first to last. */
export type Paged<Row> =
  | { readonly status: "loading" }
  | ({ readonly status: "failed" } & PageTrouble)
  | { readonly status: "ready"; readonly rows: ReadonlyArray<Row>; readonly next: Next };

/** The store of one list's pages. */
export interface PagedStore<Row> {
  readonly subscribe: (onChange: () => void) => () => void;
  readonly getSnapshot: () => Paged<Row>;
}

/** What a client brings to the lists: its paged store, and its words for a failure. */
export interface Paging {
  readonly pagedStore: <Row>(pageAt: (span: PageSpan) => Watch<PageOf<Row>>) => PagedStore<Row>;
  readonly describeFailure: DescribeFailure;
}
