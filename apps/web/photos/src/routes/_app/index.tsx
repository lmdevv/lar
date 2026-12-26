import { CalmState } from "@lar-media/ui/components/calm-state";
import { createFileRoute } from "@tanstack/react-router";
import { ImageIcon } from "lucide-react";

/** The timeline's place. It holds no photos, since the server stores none. */
export const Route = createFileRoute("/_app/")({
  component: () => (
    <main className="flex grow items-center px-4 pb-16">
      <CalmState
        visual={<ImageIcon className="size-12 text-text-muted" strokeWidth={1.25} aria-hidden />}
        title="No photos yet"
      />
    </main>
  ),
});
