import { AppCube } from "@lar-media/ui/components/cube";
import { cn } from "@lar-media/ui/lib/utils";

/**
 * The products this account opens, each its own client on this origin that a full page load opens
 * (ADR 0020), shown by its app's cube.
 */
export const PRODUCTS = [
  { href: "/movies", label: "Movies", app: "movies" },
  { href: "/music", label: "Music", app: "music" },
] as const;

export type Product = (typeof PRODUCTS)[number];

export function ProductCube({
  product,
  className,
}: {
  readonly product: Product;
  readonly className?: string;
}) {
  return <AppCube app={product.app} className={cn("size-6", className)} />;
}
