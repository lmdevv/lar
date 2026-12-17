import { useRender } from "@base-ui/react/use-render";
import { focusRowItem, rowCards, rowIndexOf } from "@lar-media/ui/lib/row-focus";
import { cn } from "@lar-media/ui/lib/utils";
import { ChevronRightIcon } from "lucide-react";
import { useId } from "react";
import type { KeyboardEvent, ReactNode } from "react";

const onTrackKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
  const cards = rowCards(event.currentTarget);
  const items = cards.map(({ item }) => item);
  const index = rowIndexOf(cards, document.activeElement);

  if (index === -1) return;

  const target = (() => {
    switch (event.key) {
      case "ArrowRight":
        return items[index + 1];
      case "ArrowLeft":
        return items[index - 1];
      case "Home":
        return items[0];
      case "End":
        return items.at(-1);
      default:
        return undefined;
    }
  })();

  if (target === undefined) return;

  event.preventDefault();
  focusRowItem(target);
};

function SeeAll(props: useRender.ComponentProps<"a">) {
  const { render, ...rest } = props;

  return useRender({ defaultTagName: "a", render, props: rest });
}

/**
 * A labeled, horizontally scrolling row of cards, such as Continue watching. Its title and first
 * card line up with the centered page content under the top bar, "See all" follows the title on the
 * same line, and the track bleeds off the right edge and snaps to cards; ←/→ move between cards and
 * `j`/`k` (see `moveRowFocus`) move between rows.
 *
 * @param seeAll - The link behind "See all", such as the router's `<Link to="/movies" />`. Its
 *   children and accessible name are supplied.
 */
export function MediaRow({
  title,
  seeAll,
  children,
  className,
}: {
  readonly title: string;
  readonly seeAll?: useRender.RenderProp;
  readonly children: ReactNode;
  readonly className?: string;
}) {
  const headingId = useId();

  return (
    <section
      aria-labelledby={headingId}
      className={cn("@container flex w-full flex-col", className)}
    >
      <div className="flex items-baseline gap-3 px-4 pt-6 pb-3 @3xl:px-page-inset @3xl:pt-0 @3xl:pb-3.5">
        <h2
          id={headingId}
          className="font-sans text-heading/heading font-bold tracking-tight text-text"
        >
          {title}
        </h2>
        {seeAll === undefined ? null : (
          <SeeAll
            render={seeAll}
            aria-label={`See all ${title}`}
            className="flex items-center gap-0.5 font-sans text-label/label font-medium text-text-muted transition-colors hover:text-text"
          >
            <span>See all</span>
            <ChevronRightIcon className="size-4" strokeWidth={2.25} aria-hidden />
          </SeeAll>
        )}
      </div>
      <div
        data-media-row=""
        // Catches the arrow keys its cards send up; it is no control itself.
        role="presentation"
        onKeyDown={onTrackKeyDown}
        className="flex snap-x snap-mandatory scroll-px-4 gap-3 overflow-x-auto overscroll-x-contain px-4 py-1 scrollbar-none @3xl:scroll-pr-page-gutter @3xl:scroll-pl-page-inset @3xl:gap-4 @3xl:px-page-inset"
      >
        {children}
      </div>
    </section>
  );
}
