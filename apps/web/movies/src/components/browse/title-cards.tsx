import type { ContinueWatchingItem, TitleCard } from "@/lib/catalog";
import { LandscapeCard, PosterCard } from "@lar-media/ui/components/media-card";
import { buttonVariants } from "@lar-media/ui/lib/button-variants";
import { cn } from "@lar-media/ui/lib/utils";
import { usePlatform } from "@lar-media/sdk/react";
import { Link } from "@tanstack/react-router";
import { InfoIcon } from "lucide-react";

import { artworkUrl } from "@/lib/artwork";
import { episodeCode, facts, formatRemaining, progressFraction } from "@/lib/format";

import { ContinueMenu, TitleMenu } from "./title-menu";

/** A 2:3 poster linking to the title's page. `subtitle` adds the grid's `2024 · 2h 46m` line. */
export function TitlePosterCard({
  title,
  subtitle,
  badge,
  className,
}: {
  readonly title: TitleCard;
  readonly subtitle?: string | undefined;
  readonly badge?: string | undefined;
  readonly className?: string;
}) {
  return (
    <TitleMenu title={title}>
      <PosterCard
        title={title.name}
        subtitle={subtitle}
        image={artworkUrl(title.artwork.poster, "poster")}
        badge={badge}
        className={className}
        render={<Link to="/title/$titleId" params={{ titleId: title.id }} />}
      />
    </TitleMenu>
  );
}

interface ContinueText {
  readonly title: string;
  readonly subtitle: string | undefined;
}

const continueText = (item: ContinueWatchingItem): ContinueText => {
  const left =
    item.progress === null || item.progress.watched
      ? undefined
      : formatRemaining(item.progress.durationMs - item.progress.positionMs);

  if (item.episode === null) return { title: item.title.name, subtitle: left };

  const code = episodeCode(item.episode);

  return {
    title: `${item.title.name} · ${code}`,
    subtitle: item.reason === "next" ? facts("Next", item.episode.name) : left,
  };
};

/**
 * A Continue watching card: resumes the movie or episode in one click, with an info link in the
 * artwork's corner to the title's page.
 */
export function ContinueCard({ item }: { readonly item: ContinueWatchingItem }) {
  const text = continueText(item);
  const progress = progressFraction(item.progress);
  const platform = usePlatform();

  // The card opens the player, whose route loads nothing on hover, but its menu reads the title's
  // page: hovering or focusing it starts that read, which the SDK then keeps.
  const warmTitle = {
    onPointerEnter: () => void platform.movies.titles.get.preload({ titleId: item.title.id }),
    onFocus: () => void platform.movies.titles.get.preload({ titleId: item.title.id }),
  };

  return (
    <ContinueMenu item={item} name={text.title}>
      <LandscapeCard
        title={text.title}
        subtitle={text.subtitle}
        image={artworkUrl(
          item.episode?.still ?? item.title.artwork.backdrop ?? item.title.artwork.poster,
          "card",
        )}
        progress={progress ?? undefined}
        action={
          <Link
            to="/title/$titleId"
            params={{ titleId: item.title.id }}
            aria-label={`More info about ${item.title.name}`}
            className={cn(
              buttonVariants({ variant: "secondary" }),
              "size-8 rounded-pill p-0 [&_svg]:size-4.5",
            )}
            {...warmTitle}
          >
            <InfoIcon strokeWidth={1.75} aria-hidden />
          </Link>
        }
        render={
          <Link
            to="/watch/$titleId"
            params={{ titleId: item.title.id }}
            search={item.episode === null ? {} : { episodeId: item.episode.id }}
            aria-label={`Resume ${text.title}`}
            {...warmTitle}
          />
        }
      />
    </ContinueMenu>
  );
}
