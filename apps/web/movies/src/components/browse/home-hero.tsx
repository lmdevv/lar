import { featuredDetailOf } from "@/lib/catalog";
import type { FeaturedDetail, TitleCard } from "@/lib/catalog";
import { usePlatform, usePlatformQuery } from "@lar-media/sdk/react";
import { Badge } from "@lar-media/ui/components/badge";
import { buttonVariants } from "@lar-media/ui/lib/button-variants";
import { Hero } from "@lar-media/ui/components/hero";
import { PlayGlyph } from "@lar-media/ui/components/icons";
import { Link } from "@tanstack/react-router";
import { InfoIcon } from "lucide-react";
import { useState } from "react";
import type { ReactNode } from "react";

import { artworkUrl } from "@/lib/artwork";
import { facts, formatRuntime, plural } from "@/lib/format";
import { versionBadges } from "@/lib/media-facts";
import { orSkip } from "@/lib/query-state";

import { playTarget, watchSearch } from "./play-target";
import { newBadge } from "./new-badge";

const titleArt = (title: TitleCard): ReactNode => {
  const logo = artworkUrl(title.artwork.logo, "card");

  if (logo === undefined) return undefined;

  return (
    <img
      src={logo}
      alt={title.name}
      className="h-24 max-w-80 object-contain object-left md:h-40 md:max-w-140"
    />
  );
};

/**
 * The billboard on Home for `featured`. Home sends what it shows beyond the card as `detail`; when
 * Home could not, it asks for the title's page and reads the same from it.
 */
export function HomeHero({
  featured,
  detail,
}: {
  readonly featured: TitleCard;
  readonly detail: FeaturedDetail | undefined;
}) {
  const platform = usePlatform();
  const [now] = useState(Date.now);
  const given = detail?.id === featured.id ? detail : undefined;

  const page = usePlatformQuery(
    platform.movies.titles.get,
    ...orSkip(given === undefined ? { titleId: featured.id } : null),
  );

  const loaded = given ?? (page.status === "success" ? featuredDetailOf(page.data) : null);
  const target = loaded === null ? null : playTarget({ kind: featured.kind, ...loaded });
  const version = loaded?.version ?? null;
  const badges = version === null ? [] : versionBadges(version).slice(0, 2);

  return (
    <Hero
      className="pt-17"
      title={featured.name}
      titleArt={titleArt(featured)}
      backdrop={artworkUrl(featured.artwork.backdrop, "backdrop")}
      highlight={newBadge(featured, now) === undefined ? undefined : "New this week"}
      facts={facts(
        featured.year,
        featured.kind === "show"
          ? loaded === null
            ? null
            : plural(loaded.seasonCount, "season", "seasons")
          : featured.runtimeMs === null
            ? null
            : formatRuntime(featured.runtimeMs),
        featured.certification,
      )}
      badges={badges.map((badge) => (
        <Badge key={badge}>{badge}</Badge>
      ))}
      overview={loaded?.overview ?? undefined}
      actions={
        <>
          {featured.available ? (
            <Link
              to="/watch/$titleId"
              params={{ titleId: featured.id }}
              search={watchSearch(target?.episodeId, false)}
              className={buttonVariants({ size: "lg" })}
            >
              <PlayGlyph />
              {target?.label ?? "Play"}
            </Link>
          ) : null}
          <Link
            to="/title/$titleId"
            params={{ titleId: featured.id }}
            className={buttonVariants({ variant: "secondary", size: "lg" })}
          >
            <InfoIcon strokeWidth={1.75} aria-hidden />
            More info
          </Link>
        </>
      }
    />
  );
}
