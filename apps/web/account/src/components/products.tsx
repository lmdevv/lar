import { cn } from "@lar-media/ui/lib/utils";

import type { Me } from "@/session/platform-types";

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

type Product = (typeof PRODUCTS)[number] | typeof PHOTOS;

/**
 * The products to offer a session: Photos only to one that may put photos there, which a person's
 * tile on a shared device may not.
 */
export const productsFor = ({ scopes }: Pick<Me, "scopes">): ReadonlyArray<Product> =>
  scopes.includes("photos:edit") ? [...PRODUCTS, PHOTOS] : PRODUCTS;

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
