import { momentTitle } from "@lar-media/photos-core/dates";
import { cameraName, offsetText, settingsOf } from "@lar-media/photos-core/details";
import type { OwnDetail, PhotoDetail } from "@lar-media/photos-core/details";
import { lengthOf } from "@lar-media/photos-core/tile-words";
import {
  ApertureIcon,
  CalendarIcon,
  FolderIcon,
  ImageIcon,
  LockIcon,
  MapPinIcon,
  Trash2Icon,
  UserIcon,
  VideoIcon,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";

import { useDaysLeft } from "@/timeline/days-left";

type LentDetail = Extract<PhotoDetail, { readonly seenIn: "album" }>;

const UNITS = ["byte", "kilobyte", "megabyte", "gigabyte"] as const;

const STEP = 1000;

/** A file's size, such as `4.2 MB`. */
export const sizeText = (bytes: number): string => {
  const step = Math.min(
    UNITS.length - 1,
    Math.floor(Math.log(Math.max(1, bytes)) / Math.log(STEP)),
  );

  return new Intl.NumberFormat(undefined, {
    style: "unit",
    unit: UNITS[step] ?? "byte",
    unitDisplay: "short",
    maximumFractionDigits: 1,
  }).format(bytes / STEP ** step);
};

const DEGREES = 5;

function Fact({
  icon: Icon,
  name,
  lines,
}: {
  readonly icon: LucideIcon;
  readonly name: string;
  readonly lines: ReadonlyArray<string | null>;
}) {
  const [first, ...rest] = lines.filter((line) => line !== null && line !== "");

  if (first === undefined) return null;

  return (
    <div className="flex gap-4">
      <dt className="pt-0.5">
        <Icon className="size-5 text-text-muted" strokeWidth={1.5} aria-hidden />
        <span className="sr-only">{name}</span>
      </dt>
      <dd className="min-w-0 text-body/body wrap-anywhere select-text">
        <p>{first}</p>
        {rest.map((line) => (
          <p key={line} className="text-label/label text-text-muted">
            {line}
          </p>
        ))}
      </dd>
    </div>
  );
}

const sizeOf = ({ width, height }: Pick<PhotoDetail, "width" | "height">): string | null =>
  width === null || height === null ? null : `${width} × ${height}`;

const kindIcon = ({ kind }: Pick<PhotoDetail, "kind">): LucideIcon =>
  kind === "video" ? VideoIcon : ImageIcon;

/** What an album tells of a photo it lends. The rest stays with whose photo it is. */
function LentDetails({ detail }: { readonly detail: LentDetail }) {
  return (
    <dl className="flex flex-col gap-6">
      <Fact icon={CalendarIcon} name="Taken" lines={[momentTitle(detail.takenAt)]} />
      <Fact icon={kindIcon(detail)} name="Size" lines={[sizeOf(detail)]} />
      <Fact icon={UserIcon} name="Added by" lines={[detail.addedBy?.name ?? null]} />
    </dl>
  );
}

/** How long a photo of the trash still stays; nothing for any other. */
function Stays({ goesAt }: Pick<OwnDetail, "goesAt">) {
  const spoken = useDaysLeft(goesAt)?.spoken ?? "";

  return (
    <Fact
      icon={Trash2Icon}
      name="In the trash"
      lines={[`${spoken.charAt(0).toUpperCase()}${spoken.slice(1)}`]}
    />
  );
}

/** What is known of a photo, in words: when, what file, with what camera, where, and whose. */
export function Details({ detail }: { readonly detail: PhotoDetail }) {
  return detail.seenIn === "album" ? (
    <LentDetails detail={detail} />
  ) : (
    <OwnDetails detail={detail} />
  );
}

function OwnDetails({ detail }: { readonly detail: OwnDetail }) {
  const { camera, clip, position, place, takenOffset, takenFrom, goesAt } = detail;

  return (
    <dl className="flex flex-col gap-6">
      <Fact
        icon={CalendarIcon}
        name="Taken"
        lines={[
          momentTitle(detail.takenAt),
          takenOffset === null ? null : offsetText(takenOffset),
          takenFrom === "exif" ? null : "Guessed from the file",
        ]}
      />
      <Fact
        icon={kindIcon(detail)}
        name="File"
        lines={[
          detail.name,
          [sizeOf(detail), sizeText(detail.bytes)].filter((part) => part !== null).join(" · "),
        ]}
      />
      {clip === null ? null : (
        <Fact
          icon={VideoIcon}
          name="Clip"
          lines={[
            clip.name,
            [clip.durationMs === null ? null : lengthOf(clip.durationMs), sizeText(clip.bytes)]
              .filter((part) => part !== null)
              .join(" · "),
          ]}
        />
      )}
      {camera === null ? null : (
        <Fact
          icon={ApertureIcon}
          name="Camera"
          lines={[cameraName(camera), camera.lens, settingsOf(camera)]}
        />
      )}
      {position === null ? null : (
        <Fact
          icon={MapPinIcon}
          name="Place"
          lines={[`${position.lat.toFixed(DEGREES)}, ${position.lng.toFixed(DEGREES)}`]}
        />
      )}
      <Fact
        icon={place.kind === "vault" ? LockIcon : FolderIcon}
        name="Kept in"
        lines={[place.kind === "vault" ? "Your vault" : place.name]}
      />
      <Stays goesAt={goesAt} />
    </dl>
  );
}
