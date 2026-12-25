import { cn } from "@lar-media/ui/lib/utils";

/** One pulsing placeholder shape: `bar` for a line of text, `card` for artwork. */
export function Block({
  className,
  tone = "card",
}: {
  readonly className: string;
  readonly tone?: "bar" | "card";
}) {
  return (
    <div
      aria-hidden
      className={cn(
        "shrink-0 motion-safe:animate-pulse",
        tone === "bar" ? "bg-text/6" : "bg-text/5",
        className,
      )}
    />
  );
}

/**
 * The billboard placeholder. `inset` draws the scanning layout: a rounded box inside the page
 * margins; otherwise it fills the hero's full-bleed space.
 */
export function HeroSkeleton({ inset = false }: { readonly inset?: boolean }) {
  const bars = (
    <>
      <Block tone="bar" className="h-14 w-60 rounded-inner md:w-90" />
      <Block tone="bar" className="h-3.5 w-40 rounded-poster md:w-60" />
      <div className="flex gap-3 pt-1">
        <Block tone="bar" className="h-11 w-27.5 rounded-control" />
        <Block tone="bar" className="h-11 w-35 rounded-control" />
      </div>
    </>
  );

  if (inset) {
    return (
      <div aria-hidden className="px-4 md:px-page-gutter">
        <div className="mx-auto flex h-110 w-full max-w-content flex-col justify-end gap-3.5 rounded-card bg-surface-raised p-5 md:h-90 md:rounded-control md:p-10">
          {bars}
        </div>
      </div>
    );
  }

  return (
    <div
      aria-hidden
      className="flex h-130 flex-col justify-end bg-surface-raised px-4 pb-16 md:h-190 md:px-page-gutter md:pb-30"
    >
      <div className="mx-auto flex w-full max-w-content flex-col gap-3.5">{bars}</div>
    </div>
  );
}

/** A row of blank cards under a blank heading. */
export function RowSkeleton({
  kind,
  heading = true,
}: {
  readonly kind: "poster" | "landscape";
  readonly heading?: boolean;
}) {
  return (
    <div aria-hidden className="flex flex-col gap-3.5 overflow-hidden px-4 md:px-page-inset">
      {heading ? <Block tone="bar" className="h-5 w-55 rounded-poster bg-surface-raised" /> : null}
      <div className="flex gap-2.5 md:gap-4">
        {Array.from({ length: 8 }, (_, index) => (
          <div
            key={index}
            className={cn(
              "flex shrink-0 flex-col gap-2",
              kind === "poster" ? "w-42" : "w-64 md:w-72",
            )}
          >
            <Block
              className={cn(
                "w-full rounded-poster",
                kind === "poster" ? "aspect-2/3" : "aspect-video",
              )}
            />
            <div className="flex flex-col gap-1">
              <Block tone="bar" className="h-4 w-3/4 rounded-bar" />
              {kind === "landscape" ? (
                <Block tone="bar" className="h-3.5 w-1/2 rounded-bar" />
              ) : null}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

/** A grid of blank posters with their two text lines, for the Movies, Shows and My List grids. */
export function PosterGridSkeleton({ count = 14 }: { readonly count?: number }) {
  return (
    <div
      aria-hidden
      className="grid grid-cols-2 gap-x-4 gap-y-6 sm:grid-cols-3 md:grid-cols-[repeat(auto-fill,minmax(var(--spacing-42),1fr))] md:gap-x-5.5 md:gap-y-8"
    >
      {Array.from({ length: count }, (_, index) => (
        <div key={index} className="flex flex-col gap-1.5">
          <Block className="aspect-2/3 w-full rounded-poster" />
          <Block tone="bar" className="mt-1 h-3.5 w-3/4 rounded-bar" />
          <Block tone="bar" className="h-3 w-1/2 rounded-bar" />
        </div>
      ))}
    </div>
  );
}
