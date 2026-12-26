import type { PlatformSdk } from "@lar-media/sdk/promise";
import {
  ApertureIcon,
  CalendarIcon,
  FolderIcon,
  ImageIcon,
  LockIcon,
  MapPinIcon,
  VideoIcon,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";

import { momentTitle } from "@/timeline/dates";

/** Everything the server tells of one photo. */
export type PhotoDetail = Extract<
  Awaited<ReturnType<PlatformSdk["photos"]["assets"]["get"]>>,
  { readonly seenIn: "place" }
>;

type Camera = NonNullable<PhotoDetail["camera"]>;

const HOUR = 60;

/** An offset from UTC, such as `UTC+05:30`. */
export const offsetText = (minutes: number): string => {
  const ahead = Math.abs(minutes);
  const hours = String(Math.floor(ahead / HOUR)).padStart(2, "0");

  return `UTC${minutes < 0 ? "-" : "+"}${hours}:${String(ahead % HOUR).padStart(2, "0")}`;
};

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

/** How long the shutter was open, such as `1/250 s`. */
const shutterText = (seconds: number): string =>
  seconds > 0 && seconds < 0.4 ? `1/${Math.round(1 / seconds)} s` : `${seconds} s`;

/** A number a file wrote down, without the noise of how it did. */
const plain = (value: number): string =>
  new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(value);

/** The camera's name. Many models name their maker already. */
export const cameraName = ({ make, model }: Pick<Camera, "make" | "model">): string | null => {
  if (make === null || model === null) return model ?? make;

  return model.toLowerCase().startsWith(make.toLowerCase()) ? model : `${make} ${model}`;
};

/** How the camera was set, such as `f/1.8 · 1/250 s · ISO 100 · 5.7 mm`, as far as the file says. */
export const settingsOf = ({
  aperture,
  exposureSeconds,
  iso,
  focalLengthMm,
}: Omit<Camera, "make" | "model" | "lens">): string =>
  [
    aperture === null ? null : `f/${plain(aperture)}`,
    exposureSeconds === null ? null : shutterText(exposureSeconds),
    iso === null ? null : `ISO ${iso}`,
    focalLengthMm === null ? null : `${plain(focalLengthMm)} mm`,
  ]
    .filter((part) => part !== null)
    .join(" · ");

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

/** What is known of a photo, in words: when, what file, with what camera, where, and whose. */
export function Details({ detail }: { readonly detail: PhotoDetail }) {
  const { camera, position, place, takenOffset, takenFrom, width, height } = detail;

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
        icon={detail.kind === "video" ? VideoIcon : ImageIcon}
        name="File"
        lines={[
          detail.name,
          [
            width === null || height === null ? null : `${width} × ${height}`,
            sizeText(detail.bytes),
          ]
            .filter((part) => part !== null)
            .join(" · "),
        ]}
      />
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
    </dl>
  );
}
