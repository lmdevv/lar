import type { MediaFile, ShowStatus, TitleFacts } from "@/lib/catalog";
import { MediaLabels } from "@lar-media/sdk/effect";
import { Badge } from "@lar-media/ui/components/badge";
import { cn } from "@lar-media/ui/lib/utils";
import { HardDriveIcon } from "lucide-react";
import type { ReactNode } from "react";

import { artworkUrl } from "@/lib/artwork";
import { facts, formatRuntime, plural } from "@/lib/format";
import { trackSummary } from "@/lib/media-facts";
import { formatDate, languageName, titleLinks } from "@/lib/metadata";

import {
  CastAndCrew,
  CreditSummary,
  ExternalLinks,
  GenreLinks,
  PeopleLinks,
  Scores,
} from "./title-extras";

const LONG_NAME = 12;

const STARRING = 3;

const STATUS_LABELS: Readonly<Record<ShowStatus, string>> = {
  returning: "Returning series",
  ended: "Ended",
  canceled: "Canceled",
  "in-production": "In production",
  planned: "Planned",
};

type Links = ReturnType<typeof titleLinks>;

/**
 * The parts of a title's page that differ by who views it: a household member's page and a
 * guest's each give their own to {@link TitleView}.
 */
export interface TitleViewParts {
  /** Under the name, over the backdrop: the episode a guest's link names. */
  readonly subheading?: ReactNode;
  /** Above the facts: a missing file's warning, or who shared the link. */
  readonly notice?: ReactNode;
  /** Badges after the facts, of the version Play starts. */
  readonly badges: ReadonlyArray<string>;
  readonly actions: ReactNode;
  /** Under the actions, such as how far the viewer has watched. */
  readonly progress?: ReactNode;
  /** The file Play starts, whose line sits under the credits and whose tracks beside them. */
  readonly file?: MediaFile | undefined;
  /** The episodes section of a show. */
  readonly episodes?: ReactNode;
  /** Rows after the cast and crew, such as the collection and More like this. */
  readonly rows?: ReactNode;
}

const lengthFact = (title: TitleFacts): string | null =>
  title.kind === "show"
    ? plural(title.seasons.length, "season", "seasons")
    : title.runtimeMs === null
      ? null
      : formatRuntime(title.runtimeMs);

export function TitleView({
  title,
  subheading,
  notice,
  badges,
  actions,
  progress,
  file,
  episodes,
  rows,
}: TitleViewParts & { readonly title: TitleFacts }) {
  const backdrop = artworkUrl(title.artwork.backdrop, "backdrop");
  const logo = artworkUrl(title.artwork.logo, "card");
  const links = titleLinks(title.kind, title.externalIds);

  return (
    <div className="flex flex-col">
      <div
        className="relative isolate flex h-96 flex-col justify-end bg-dark-surface bg-cover bg-center px-4 pb-6 md:h-145 md:px-page-gutter md:pb-8"
        style={backdrop === undefined ? undefined : { backgroundImage: `url("${backdrop}")` }}
      >
        <div
          aria-hidden
          className="absolute inset-0 -z-10 bg-linear-to-r from-dark-bg/70 to-transparent to-60%"
        />
        <div
          aria-hidden
          className="absolute inset-0 -z-10 bg-linear-to-b from-dark-bg/55 via-transparent via-20% to-page to-92%"
        />
        <div className="mx-auto flex w-full max-w-content flex-col gap-3.5">
          <TitleHeading title={title} logo={logo} />
          {subheading}
        </div>
      </div>
      <div className="w-full px-4 pb-12 md:px-page-gutter">
        <div className="mx-auto flex w-full max-w-content flex-col gap-10 lg:flex-row lg:gap-16">
          <div className="flex min-w-0 flex-1 flex-col gap-5 lg:max-w-200">
            {notice}
            <FactLine title={title} badges={badges} />
            <Scores ratings={title.ratings} />
            <div className="flex flex-wrap items-center gap-3">{actions}</div>
            {progress}
            {title.overview === null ? null : (
              <p className="max-w-170 pt-2 text-lead/6.75 text-text">{title.overview}</p>
            )}
            <CreditSummary credits={title.crew} kinds={["creator", "director", "writer"]} />
            {file === undefined ? null : (
              <p className="flex items-center gap-2 pt-1 font-mono text-caption/caption text-text-muted">
                <HardDriveIcon className="size-3.5" strokeWidth={1.75} aria-hidden />
                {facts(
                  file.versionName,
                  file.probe.container,
                  MediaLabels.sizeLabel(file.sizeBytes),
                )}
              </p>
            )}
          </div>
          <TitleMeta title={title} file={file} links={links} />
        </div>
      </div>
      {episodes}
      <div className="flex flex-col gap-11 pb-20">
        <CastAndCrew title={title} />
        {rows}
      </div>
    </div>
  );
}

function FactLine({
  title,
  badges,
}: {
  readonly title: TitleFacts;
  readonly badges: ReadonlyArray<string>;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2.5 text-body/body text-text">
      {title.year === null ? null : <span>{title.year}</span>}
      {title.certification === null ? null : (
        <Badge className="border-text/40 font-sans font-semibold">{title.certification}</Badge>
      )}
      <span>{lengthFact(title)}</span>
      {badges.map((badge) => (
        <Badge key={badge} className="border-text/40">
          {badge}
        </Badge>
      ))}
    </div>
  );
}

function TitleHeading({
  title,
  logo,
}: {
  readonly title: TitleFacts;
  readonly logo: string | undefined;
}) {
  return (
    <div className="flex flex-col gap-3.5">
      {logo === undefined ? (
        <h1
          className={cn(
            "font-hero text-text",
            title.name.length > LONG_NAME
              ? "text-title/title tracking-display md:text-display/display"
              : "text-display/display tracking-display md:text-hero/26 md:tracking-hero",
          )}
        >
          {title.name.length <= LONG_NAME ? title.name.toUpperCase() : title.name}
        </h1>
      ) : (
        <img
          src={logo}
          alt={title.name}
          className="h-18 max-w-80 object-contain object-left brightness-0 md:h-30 md:max-w-140 dark:filter-none"
        />
      )}
      {title.tagline === null ? null : (
        <p className="text-body/body font-tagline tracking-spread text-text uppercase md:text-heading/6">
          {title.tagline}
        </p>
      )}
    </div>
  );
}

function TitleMeta({
  title,
  file,
  links,
}: {
  readonly title: TitleFacts;
  readonly file: MediaFile | undefined;
  readonly links: Links;
}) {
  const tracks = file === undefined ? null : trackSummary(file);
  const show = title.kind === "show";

  return (
    <dl className="flex max-w-140 grow flex-col gap-4.5 pt-0.5 lg:basis-0">
      {title.cast.length === 0 ? null : (
        <Meta label="Starring">
          <PeopleLinks people={title.cast.slice(0, STARRING)} />
        </Meta>
      )}
      {title.genres.length === 0 ? null : (
        <Meta label="Genres">
          <GenreLinks genres={title.genres} />
        </Meta>
      )}
      {title.studios.length === 0 ? null : (
        <Meta label={show ? "Network" : "Studio"}>{title.studios.join(", ")}</Meta>
      )}
      {title.releaseDate === null ? null : (
        <Meta label={show ? "First aired" : "Released"}>{formatDate(title.releaseDate)}</Meta>
      )}
      {title.status === null ? null : <Meta label="Status">{STATUS_LABELS[title.status]}</Meta>}
      {title.originalLanguage === null ? null : (
        <Meta label="Original language">
          {facts(languageName(title.originalLanguage), title.originalName)}
        </Meta>
      )}
      {tracks === null ? null : <Meta label="Audio · Subtitles">{tracks}</Meta>}
      {links.length === 0 ? null : (
        <Meta label="Elsewhere">
          <ExternalLinks links={links} />
        </Meta>
      )}
    </dl>
  );
}

function Meta({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <dt className="text-caption/caption font-semibold tracking-caps text-text-muted uppercase">
        {label}
      </dt>
      <dd className="text-body/body text-text">{children}</dd>
    </div>
  );
}
