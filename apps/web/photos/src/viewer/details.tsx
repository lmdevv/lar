import { staysText } from "@lar-media/photos-core/days-left";
import { photoFacts } from "@lar-media/photos-core/details";
import type { Fact as FactOf, OwnDetail, PhotoDetail } from "@lar-media/photos-core/details";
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

/** What a photo's fact is drawn with; what the file is says it for the photo itself. */
const ICONS = {
  Taken: CalendarIcon,
  Clip: VideoIcon,
  Camera: ApertureIcon,
  Place: MapPinIcon,
  "Added by": UserIcon,
} as const;

const iconOf = (name: FactOf["name"], detail: PhotoDetail): LucideIcon => {
  if (name === "File" || name === "Size") return detail.kind === "video" ? VideoIcon : ImageIcon;

  if (name === "Kept in") {
    return detail.seenIn === "place" && detail.place.kind === "vault" ? LockIcon : FolderIcon;
  }

  return ICONS[name];
};

function Fact({
  icon: Icon,
  name,
  lines,
}: {
  readonly icon: LucideIcon;
  readonly name: string;
  readonly lines: ReadonlyArray<string>;
}) {
  const [first, ...rest] = lines;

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

/** How long a photo of the trash still stays; nothing for any other. */
function Stays({ goesAt }: Pick<OwnDetail, "goesAt">) {
  const left = useDaysLeft(goesAt);

  return left === null ? null : (
    <Fact icon={Trash2Icon} name="In the trash" lines={[staysText(left)]} />
  );
}

/** What is known of a photo, in words: when, what file, with what camera, where, and whose. */
export function Details({ detail }: { readonly detail: PhotoDetail }) {
  return (
    <dl className="flex flex-col gap-6">
      {photoFacts(detail).map(({ name, lines }) => (
        <Fact key={name} icon={iconOf(name, detail)} name={name} lines={lines} />
      ))}
      {detail.seenIn === "place" ? <Stays goesAt={detail.goesAt} /> : null}
    </dl>
  );
}
