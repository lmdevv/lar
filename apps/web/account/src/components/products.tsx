import type { PlatformSdk } from "@lar-media/sdk/promise";
import { usePlatform, usePlatformQuery } from "@lar-media/sdk/react";
import { preloadFirstPage, useAllPages } from "@lar-media/ui/lib/pages";
import type { PageOpts } from "@lar-media/ui/lib/pages";
import { sessionHolds } from "@lar-media/ui/lib/session-identity";
import { cn } from "@lar-media/ui/lib/utils";

import { useMe } from "@/session/me";

import movies from "../../../../../brand/lar-movies.svg";
import music from "../../../../../brand/lar-music.svg";
import photos from "../../../../../brand/lar-photos.svg";

/**
 * The products everyone in the household opens, each its own client on this origin that a full page load opens
 * (ADR 0020), with its cube: the app's mark from brand/, which its favicon and app icons share.
 */
export const PRODUCTS = [
  { href: "/movies", label: "Movies", mark: movies },
  { href: "/music", label: "Music", mark: music },
] as const;

const PHOTOS = { href: "/photos", label: "Photos", mark: photos } as const;

export type Product = (typeof PRODUCTS)[number] | typeof PHOTOS;

const librariesPage = (paginationOpts: PageOpts) => ({ paginationOpts });

/** Libraries per page: enough that a household's are on the first one. */
const LIBRARY_ROWS = 200;

/** Loads what decides which products {@link useProducts} offers, for a page they lay out. */
export const preloadProducts = async (platform: PlatformSdk): Promise<void> => {
  if (!(await sessionHolds(platform, "photos:read"))) return;

  await Promise.all([
    platform.photos.vault.get.preload(),
    preloadFirstPage(platform.core.libraries.list, librariesPage, LIBRARY_ROWS),
  ]);
};

/**
 * The products to offer the signed-in person: Photos only once they have photos of their own or a
 * photo library is shared with them. A session that may not read photos, such as a tile on a shared
 * device, asks for none and is offered none.
 */
export const useProducts = (): ReadonlyArray<Product> => {
  const { core, photos: vaults } = usePlatform();
  const { scopes } = useMe();
  const reads = scopes.includes("photos:read");
  const vault = usePlatformQuery(vaults.vault.get, ...(reads ? [] : (["skip"] as const)));
  const libraries = useAllPages(core.libraries.list, librariesPage, LIBRARY_ROWS);

  const has =
    (vault.status === "success" && vault.data !== null) ||
    (libraries.status === "ready" && libraries.rows.some(({ kind }) => kind === "photos"));

  return reads && has ? [...PRODUCTS, PHOTOS] : PRODUCTS;
};

/** Decorative: the text beside it names the product. */
export function ProductCube({
  product,
  className,
}: {
  readonly product: Product;
  readonly className?: string;
}) {
  return <img src={product.mark} alt="" className={cn("size-6 shrink-0", className)} />;
}
