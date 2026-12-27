import { createFileRoute } from "@tanstack/react-router";

import { preloadProducts, useProducts } from "@/components/products";
import { Shell } from "@/components/shell";
import { HomeView } from "@/screens/people/home";
import { useMe } from "@/session/me";

export const Route = createFileRoute("/home")({
  head: () => ({ meta: [{ title: "Lar" }] }),
  // How many products there are decides the page's layout.
  loader: ({ context: { platform } }) => preloadProducts(platform),
  component: HomePage,
});

function HomePage() {
  const me = useMe();
  const products = useProducts();

  return (
    <Shell field="home">
      <HomeView me={me} products={products} />
    </Shell>
  );
}
