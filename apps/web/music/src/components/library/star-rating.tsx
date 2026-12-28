import { StarIcon } from "lucide-react";
import type { KeyboardEvent } from "react";

import { DropdownMenuRadioGroup, DropdownMenuRadioItem } from "@/components/ui/dropdown-menu";
import { Tooltip } from "@/components/ui/tooltip";
import type { Stars, Track } from "@/lib/models";
import { useStars } from "@/lib/use-stars";
import { cn } from "@/lib/utils";

const STARS = [1, 2, 3, 4, 5] as const satisfies ReadonlyArray<Stars>;

const inWords = (stars: Stars): string => (stars === 1 ? "1 star" : `${stars} stars`);

/** Names the song and your rating of it, which stays unsaid until the server has answered. */
const groupLabel = (title: string, rating: Stars | null | undefined): string =>
  rating === undefined
    ? `Rate ${title}`
    : `Rate ${title}: ${rating === null ? "not rated" : inWords(rating)}`;

const starLabel = (star: Stars, rating: Stars | null | undefined): string =>
  star === rating ? `${inWords(star)}, your rating. Choose again to clear it` : inWords(star);

function Star({ filled }: { readonly filled: boolean }) {
  return (
    <StarIcon
      aria-hidden
      className={cn("size-4.5", filled ? "text-text" : "text-text-muted")}
      fill={filled ? "currentColor" : "none"}
    />
  );
}

interface StarRatingProps {
  readonly track: Pick<Track, "id" | "title">;
}

/** Five stars that rate a song; choosing the current rating clears it. */
export function StarButtons({ track }: StarRatingProps) {
  const rating = useStars(track);

  if (rating === null) return null;

  const { stars, rate } = rating;

  return (
    <div
      role="group"
      aria-label={groupLabel(track.title, stars)}
      className="-ml-1.75 flex pointer-coarse:-my-1 pointer-coarse:-ml-3.25"
    >
      {STARS.map((star) => (
        <Tooltip key={star} label={star === stars ? "Clear rating" : inWords(star)}>
          <button
            type="button"
            aria-label={starLabel(star, stars)}
            aria-pressed={star === stars}
            onClick={() => void rate(star === stars ? null : star)}
            className="flex h-9 w-8 shrink-0 items-center justify-center rounded-sm outline-none hover:bg-text/10 focus-visible:ring-2 focus-visible:ring-ring/50 pointer-coarse:size-11"
          >
            <Star filled={star <= (stars ?? 0)} />
          </button>
        </Tooltip>
      ))}
    </div>
  );
}

/**
 * Moves between the stars of a menu's row with the left and right arrow keys, and keeps them from
 * the menu, which closes on the left one when it was opened from the row.
 */
const moveAlong = (event: KeyboardEvent<HTMLElement>): void => {
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;

  const star = document.activeElement;
  const next = event.key === "ArrowLeft" ? star?.previousElementSibling : star?.nextElementSibling;

  event.preventDefault();
  event.stopPropagation();

  if (next instanceof HTMLElement) next.focus();
};

/**
 * {@link StarButtons} as items of an open song menu, which stays open to show the new rating. A
 * menu's events reach the row it was opened from, where a double click plays the song, so two
 * quick choices stop here.
 */
export function StarMenuItems({ track }: StarRatingProps) {
  const rating = useStars(track);

  if (rating === null) return null;

  const { stars, rate } = rating;

  return (
    <DropdownMenuRadioGroup
      value={stars ?? null}
      aria-label={groupLabel(track.title, stars)}
      onKeyDown={moveAlong}
      onDoubleClick={(event) => event.stopPropagation()}
      className="flex shrink-0"
    >
      {STARS.map((star) => (
        <DropdownMenuRadioItem
          key={star}
          value={star}
          aria-label={starLabel(star, stars)}
          onClick={() => void rate(star === stars ? null : star)}
          className="h-9 min-w-0 grow basis-0 justify-center px-0 pointer-coarse:h-11"
        >
          <Star filled={star <= (stars ?? 0)} />
        </DropdownMenuRadioItem>
      ))}
    </DropdownMenuRadioGroup>
  );
}
