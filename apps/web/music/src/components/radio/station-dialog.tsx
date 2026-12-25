import {
  type SavedStation,
  type useRadioLibrary,
  useStationArtwork,
} from "@lar-media/player/radio";
import { ImagePlusIcon, LockIcon, PencilIcon, UsersIcon } from "lucide-react";
import { useState } from "react";

import { Button, buttonClassName } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogFooter } from "@/components/ui/dialog";
import { FieldHint, FieldLabel, Input } from "@/components/ui/input";

/** Only an existing station can be shared or removed. */
export type StationAction =
  | { readonly kind: "edit"; readonly station: SavedStation | null }
  | { readonly kind: "remove" | "share"; readonly station: SavedStation };

type Library = ReturnType<typeof useRadioLibrary>;

interface ActionProps {
  readonly library: Library;
  readonly close: () => void;
}

// The server caps a station image at 32 KiB including the encoded data URL.
const readArtwork = async (file: File) => {
  if (file.type !== "image/png" && file.type !== "image/jpeg") return null;

  try {
    const image = await createImageBitmap(file);

    try {
      const canvas = document.createElement("canvas");
      const context = canvas.getContext("2d");

      if (context === null) return null;
      const edge = Math.min(image.width, image.height);

      for (const size of [512, 384, 256, 160, 96]) {
        canvas.width = size;
        canvas.height = size;
        context.drawImage(
          image,
          (image.width - edge) / 2,
          (image.height - edge) / 2,
          edge,
          edge,
          0,
          0,
          size,
          size,
        );
        const data = canvas.toDataURL("image/jpeg", 0.85);

        if (data.length <= 32 * 1024) return data;
      }
    } finally {
      image.close();
    }
  } catch {
    return null;
  }

  return null;
};

function Editor({
  station,
  library,
  close,
}: ActionProps & { readonly station: SavedStation | null }) {
  const [name, setName] = useState(station?.name ?? "");
  const [url, setUrl] = useState("");
  const [artwork, setArtwork] = useState<string | null | undefined>();
  const [upload, setUpload] = useState<"idle" | "reading" | "invalid">("idle");
  const custom = artwork === undefined ? (station?.artUrl ?? null) : artwork;
  const cover = useStationArtwork(url.trim() ? null : (station?.stationuuid ?? null), custom);
  const disabled = upload === "reading" || !name.trim() || (station === null && !url.trim());

  const choose = async (file: File) => {
    setUpload("reading");
    const data = await readArtwork(file);

    if (data !== null) setArtwork(data);
    setUpload(data === null ? "invalid" : "idle");
  };

  const save = async () => {
    if (!disabled && (await library.submit(station, name, url, artwork))) close();
  };

  return (
    <DialogContent
      title={station ? "Edit station" : "Add station"}
      description={
        station?.shared === true
          ? "Changes apply to everyone who can listen."
          : "Only you can listen until you share this station."
      }
    >
      <form
        className="flex flex-col gap-5"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <div className="flex flex-col gap-1.5">
          <FieldLabel htmlFor="radio-name">Station name</FieldLabel>
          <Input
            id="radio-name"
            required
            autoComplete="off"
            maxLength={120}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <FieldLabel htmlFor="radio-url">Stream URL</FieldLabel>
          <Input
            id="radio-url"
            type="url"
            required={station === null}
            maxLength={4096}
            autoComplete="off"
            placeholder="https://"
            aria-describedby="radio-url-help"
            value={url}
            onChange={(event) => setUrl(event.target.value)}
          />
          <FieldHint id="radio-url-help">
            {station
              ? "Leave blank to keep the current stream."
              : "Use an HTTP or HTTPS stream, M3U or PLS playlist."}
          </FieldHint>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {cover !== null ? (
            <img alt="Station artwork" src={cover} className="size-12 rounded-md object-cover" />
          ) : null}
          <label
            className={buttonClassName({
              variant: "outline",
              size: "sm",
              className: "has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring/50",
            })}
          >
            <ImagePlusIcon />
            {cover !== null ? "Change artwork" : "Add artwork"}
            <input
              className="sr-only"
              type="file"
              accept="image/png,image/jpeg"
              disabled={upload === "reading"}
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = "";

                if (file) void choose(file);
              }}
            />
          </label>
          {custom !== null ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={upload === "reading"}
              onClick={() => setArtwork(null)}
            >
              Remove artwork
            </Button>
          ) : null}
          {upload === "invalid" ? (
            <FieldHint role="alert" tone="danger">
              Choose a readable JPEG or PNG file.
            </FieldHint>
          ) : null}
        </div>
        {library.error !== null ? (
          <FieldHint role="alert" tone="danger">
            {library.error}
          </FieldHint>
        ) : null}
        <DialogFooter>
          <DialogClose render={<Button type="button" variant="ghost" />}>Cancel</DialogClose>
          <Button type="submit" variant="solid" disabled={disabled} pending={library.busy}>
            Save station
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}

/** Keeps the station editor and destructive actions inside the shared focus boundary. */
export function StationDialog({
  action,
  library,
  close,
}: ActionProps & { readonly action: StationAction | null }) {
  const run = async (task: Promise<boolean>) => {
    if (await task) close();
  };

  const content = () => {
    if (action === null) return null;
    const { station } = action;

    if (action.kind === "edit" || station === null)
      return <Editor station={station} library={library} close={close} />;

    const error =
      library.error !== null ? (
        <FieldHint role="alert" tone="danger">
          {library.error}
        </FieldHint>
      ) : null;

    if (action.kind === "remove")
      return (
        <DialogContent
          title={"Remove " + station.name + "?"}
          description={
            station.shared
              ? "Everyone in your household will lose access."
              : "This removes the station from your library."
          }
        >
          {error}
          <DialogFooter>
            <DialogClose render={<Button variant="ghost" />}>Cancel</DialogClose>
            <Button
              variant="danger"
              pending={library.busy}
              onClick={() => void run(library.remove(station))}
            >
              Remove
            </Button>
          </DialogFooter>
        </DialogContent>
      );

    return (
      <DialogContent title={"Share " + station.name}>
        <div className="flex flex-col divide-y divide-border rounded-md border border-border bg-surface/50">
          <button
            type="button"
            disabled={library.busy}
            onClick={() => void run(library.share(station, "view"))}
            className="flex min-h-11 w-full cursor-pointer items-center gap-3 px-3.5 py-2.5 text-left font-sans text-base/sm font-medium text-text transition-colors first:rounded-t-md last:rounded-b-md hover:bg-surface disabled:pointer-events-none disabled:opacity-(--opacity-disabled)"
          >
            <UsersIcon className="size-4 shrink-0 text-text-muted" aria-hidden />
            Household can listen
          </button>
          <button
            type="button"
            disabled={library.busy}
            onClick={() => void run(library.share(station, "edit"))}
            className="flex min-h-11 w-full cursor-pointer items-center gap-3 px-3.5 py-2.5 text-left font-sans text-base/sm font-medium text-text transition-colors first:rounded-t-md last:rounded-b-md hover:bg-surface disabled:pointer-events-none disabled:opacity-(--opacity-disabled)"
          >
            <PencilIcon className="size-4 shrink-0 text-text-muted" aria-hidden />
            Household can edit and remove
          </button>
          {station.shared ? (
            <button
              type="button"
              disabled={library.busy}
              onClick={() => void run(library.share(station, "private"))}
              className="flex min-h-11 w-full cursor-pointer items-center gap-3 px-3.5 py-2.5 text-left font-sans text-base/sm font-medium text-text transition-colors first:rounded-t-md last:rounded-b-md hover:bg-surface disabled:pointer-events-none disabled:opacity-(--opacity-disabled)"
            >
              <LockIcon className="size-4 shrink-0 text-text-muted" aria-hidden />
              Make private
            </button>
          ) : null}
        </div>
        {error}
      </DialogContent>
    );
  };

  return (
    <Dialog
      open={action !== null}
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      {content()}
    </Dialog>
  );
}
