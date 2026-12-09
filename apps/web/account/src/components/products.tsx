import { cn } from "@lar-media/ui/lib/utils";

import movies from "../../../../../brand/lar-movies.svg";
import music from "../../../../../brand/lar-music.svg";

/**
 * The products this account opens, each its own client on this origin that a full page load opens
 * (ADR 0020), with its cube: the app's mark from brand/, which its favicon and app icons share.
 */
export const PRODUCTS = [
  { href: "/movies", label: "Movies", mark: movies },
  { href: "/music", label: "Music", mark: music },
] as const;

export type Product = (typeof PRODUCTS)[number];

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
