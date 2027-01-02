import { createFileRoute } from "@tanstack/react-router";

import { FixMatchScreen, FixMatchSkeleton, preloadFixMatch } from "@/components/admin/fix-match";
import { asLibraryId } from "@/components/admin/route-params";
import { ScopeGate } from "@/components/admin/scope-gate";
import { asTitleId } from "@/lib/catalog";

export const Route = createFileRoute("/_app/admin/libraries/$libraryId/match/$titleId")({
  params: {
    parse: (raw) => ({
      libraryId: asLibraryId(raw.libraryId),
      titleId: asTitleId(raw.titleId),
    }),
    stringify: (params) => ({ libraryId: params.libraryId, titleId: params.titleId }),
  },
  head: () => ({ meta: [{ title: "Fix match · Lar Movies" }] }),
  loader: ({ context: { platform }, params }) => preloadFixMatch(platform, params),
  pendingComponent: FixMatchSkeleton,
  component: FixMatchPage,
});

function FixMatchPage() {
  const { libraryId, titleId } = Route.useParams();

  return (
    <ScopeGate access="edit">
      <FixMatchScreen key={titleId} libraryId={libraryId} titleId={titleId} />
    </ScopeGate>
  );
}
