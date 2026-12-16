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
  /** The top corner of a phone's backdrop, such as a Back button. */
  readonly corner?: ReactNode;
  /** Above the facts: a missing file's warning, or who shared the link. */
  readonly notice?: ReactNode;
  /** Badges after the facts, of the version Play starts. */
  readonly badges: ReadonlyArray<string>;
  /** The play button and the controls beside it: a row on desktop, a column on a phone. */
  readonly actions: ReactNode;
  /** Under the actions, such as how far the viewer has watched. */
  readonly progress?: ReactNode;
  /** A phone's row of labelled icon buttons under the credits. */
  readonly phoneActions: ReactNode;
  /** The file Play starts, whose line sits under the credits and whose tracks beside them. */
  readonly file?: MediaFile | undefined;
  /** The episodes section of a show. */
  readonly episodes?: ReactNode;
  /** Rows after the cast and crew, such as the collection and More like this. */
  readonly rows?: ReactNode;
}

/**
 * A movie's or a show's page, phone or desktop: the backdrop with the logo or name, the facts,
 * scores, overview, and credits, the meta column, the episodes, and the cast and crew. Everything
 * here comes from what anyone who may see the title may see; `parts` adds what the viewer may do.
 */
export function TitleView({
  title,
  phone,
  ...parts
}: TitleViewParts & { readonly title: TitleFacts; readonly phone: boolean }) {
  const look: Look = {
    backdrop: artworkUrl(title.artwork.backdrop, "backdrop"),
    logo: artworkUrl(title.artwork.logo, "card"),
    links: titleLinks(title.kind, title.externalIds),
  };

  return phone ? (
    <PhoneTitleView title={title} look={look} {...parts} />
  ) : (
    <DesktopTitleView title={title} look={look} {...parts} />
  );
}

/** The artwork and links a title's page draws, read once for either layout. */
interface Look {
  readonly backdrop: string | undefined;
  readonly logo: string | undefined;
  readonly links: Links;
}

type LayoutProps = TitleViewParts & { readonly title: TitleFacts; readonly look: Look };

const lengthFact = (title: TitleFacts): string | null =>
  title.kind === "show"
    ? plural(title.seasons.length, "season", "seasons")
    : title.runtimeMs === null
      ? null
      : formatRuntime(title.runtimeMs);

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
  phone,
}: {
  readonly title: TitleFacts;
  readonly logo: string | undefined;
  readonly phone: boolean;
}) {
  return (
    <div className="flex flex-col gap-3.5">
      {logo === undefined ? (
        <h1
          className={cn(
            "font-hero text-text",
            phone
              ? "text-hero-card/11 tracking-display"
              : title.name.length > LONG_NAME
                ? "text-display/display tracking-display"
                : "text-hero/26 tracking-hero",
          )}
        >
          {phone || title.name.length <= LONG_NAME ? title.name.toUpperCase() : title.name}
        </h1>
      ) : (
        <img
          src={logo}
          alt={title.name}
          className={cn(
            "object-contain object-left brightness-0 dark:filter-none",
            phone ? "h-14 max-w-70" : "h-30 max-w-140",
          )}
        />
      )}
      {title.tagline === null || phone ? null : (
        <p className="text-heading/6 font-tagline tracking-spread text-text uppercase">
          {title.tagline}
        </p>
      )}
    </div>
  );
}

function CastRows({
  title,
  phone,
  rows,
}: {
  readonly title: TitleFacts;
  readonly phone: boolean;
  readonly rows: ReactNode;
}) {
  return (
    <div className={cn("flex flex-col", phone ? "pt-2" : "gap-11 pb-20")}>
      <CastAndCrew title={title} />
      {rows}
    </div>
  );
}

function PhoneTitleView({
  title,
  look,
  subheading,
  corner,
  notice,
  badges,
  actions,
  progress,
  phoneActions,
  episodes,
  rows,
}: LayoutProps) {
  return (
    <div className="flex flex-col pb-36">
      <PhoneBackdrop backdrop={look.backdrop} corner={corner}>
        <TitleHeading title={title} logo={look.logo} phone />
        {subheading}
      </PhoneBackdrop>
      <div className="flex flex-col gap-3.5 px-4 pt-1">
        {notice}
        <p className="flex flex-wrap items-center gap-2 px-1 text-label/label text-text-muted">
          {facts(title.year, title.certification, lengthFact(title))}
          {badges.slice(0, 2).map((badge) => (
            <Badge key={badge} className="h-4.5 border-text/40 px-1.25 text-tab/3">
              {badge}
            </Badge>
          ))}
        </p>
        {actions}
        {progress}
        <Scores ratings={title.ratings} className="px-1" />
        {title.overview === null ? null : (
          <p className="px-1 text-body/body text-text">{title.overview}</p>
        )}
        <CreditSummary
          credits={[...title.crew, ...title.cast.slice(0, STARRING)]}
          kinds={["creator", "director"]}
          className="px-1 text-label/label"
        />
      </div>
      <div className="flex flex-wrap justify-around gap-y-3 px-6 pt-4.5 pb-1">{phoneActions}</div>
      {episodes}
      <CastRows title={title} phone rows={rows} />
      {look.links.length === 0 ? null : (
        <div className="px-5 pt-6">
          <ExternalLinks links={look.links} />
        </div>
      )}
    </div>
  );
}

function DesktopTitleView({
  title,
  look,
  subheading,
  notice,
  badges,
  actions,
  progress,
  file,
  episodes,
  rows,
}: LayoutProps) {
  return (
    <div className="flex flex-col">
      <div
        className="relative isolate flex h-145 flex-col justify-end bg-dark-surface bg-cover bg-center px-page-gutter pb-8"
        style={
          look.backdrop === undefined ? undefined : { backgroundImage: `url("${look.backdrop}")` }
        }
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
          <TitleHeading title={title} logo={look.logo} phone={false} />
          {subheading}
        </div>
      </div>
      <div className="w-full px-page-gutter pb-12">
        <div className="mx-auto flex w-full max-w-content gap-16">
          <div className="flex w-200 shrink-0 flex-col gap-5">
            {notice}
            <FactLine title={title} badges={badges} />
            <Scores ratings={title.ratings} />
            <div className="flex items-center gap-3">{actions}</div>
            {progress}
            {title.overview === null ? null : (
              <p className="w-170 pt-2 text-lead/6.75 text-text">{title.overview}</p>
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
          <TitleMeta title={title} file={file} links={look.links} />
        </div>
      </div>
      {episodes}
      <CastRows title={title} phone={false} rows={rows} />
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
    <dl className="flex max-w-140 grow basis-0 flex-col gap-4.5 pt-0.5">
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

function PhoneBackdrop({
  backdrop,
  corner,
  children,
}: {
  readonly backdrop: string | undefined;
  readonly corner: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <div
      className="relative isolate flex h-75 flex-col justify-between bg-dark-surface-raised bg-cover bg-center pt-[max(env(safe-area-inset-top),var(--spacing-12))]"
      style={backdrop === undefined ? undefined : { backgroundImage: `url("${backdrop}")` }}
    >
      <div
        aria-hidden
        className="absolute inset-0 -z-10 bg-linear-to-b from-dark-bg/50 via-transparent via-30% to-page to-94%"
      />
      <div className="on-media flex px-4">{corner}</div>
      <div className="flex flex-col gap-2 px-5 pb-2">{children}</div>
    </div>
  );
}
