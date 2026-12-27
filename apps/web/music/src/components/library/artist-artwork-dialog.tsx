import { ARTIST_ARTWORK_MAX_BYTES } from "@lar-media/contracts/artist-artwork";
import type { ArtistArtworkSlot, ArtistArtworkSource } from "@lar-media/contracts/artist-artwork";
import { sizedArtworkUrl } from "@lar-media/contracts/artwork";
import { ArtistId } from "@lar-media/contracts/ids";
import { createMediaServer } from "@lar-media/sdk/promise";
import { useLoadableArtist, usePlatform } from "@lar-media/sdk/react";
import { Schema } from "effect";
import { RefreshCwIcon, Trash2Icon, UploadIcon } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogFooter } from "@/components/ui/dialog";
import { MEDIA_BASE_URL } from "@/env";
import { toastFailure } from "@/lib/action";
import { placeholderGradient } from "@/lib/art";
import { artSrc } from "@/lib/art-src";
import { artworkFileProblem, base64Of } from "@/lib/artwork-file";
import type { ArtistCard } from "@/lib/models";

import { ArtistAvatar } from "./artist-avatar";

const decodeArtistId = Schema.decodeUnknownSync(ArtistId);

const SOURCE_LABELS: Readonly<Record<ArtistArtworkSource, string>> = {
  manual: "Manual",
  sidecar: "Local folder",
  remote: "Automatic",
};

type PendingAction = `${"upload" | "clear"}-${ArtistArtworkSlot}` | "refresh";

/** Manages an artist's portrait and cover banner: upload one, clear an upload, or look both up. */
export function ArtistArtworkDialog({
  artist,
  open,
  onOpenChange,
}: {
  readonly artist: ArtistCard;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <ArtistArtworkPanel artist={artist} />
    </Dialog>
  );
}

function ArtistArtworkPanel({ artist }: { readonly artist: ArtistCard }) {
  const platform = usePlatform();
  const [pending, setPending] = useState<PendingAction | null>(null);
  const [{ coverUrl }, markFailed] = useLoadableArtist(artist);

  const media = useMemo(
    () => createMediaServer({ url: MEDIA_BASE_URL, session: platform.session }),
    [platform],
  );

  /** Runs `call` as `action`, then shows the line it answers, or why it failed. */
  const run = async (action: PendingAction, call: () => Promise<string>): Promise<void> => {
    setPending(action);

    try {
      toast.success(await call());
    } catch (cause) {
      toastFailure(cause);
    } finally {
      setPending(null);
    }
  };

  const slotProps = (slot: ArtistArtworkSlot, name: string) =>
    ({
      name,
      source: (slot === "portrait" ? artist.portraitSource : artist.coverSource) ?? null,
      pending:
        pending === `upload-${slot}` ? "upload" : pending === `clear-${slot}` ? "clear" : null,
      busy: pending !== null,
      onUpload: (file: File) =>
        void run(`upload-${slot}`, async () => {
          const problem = artworkFileProblem(file, ARTIST_ARTWORK_MAX_BYTES);

          if (problem !== null) throw new Error(problem);

          await media.run("artistArtwork.upload", {
            artistId: decodeArtistId(artist.id),
            slot,
            imageBase64: await base64Of(file),
          });

          return `Updated ${name}`;
        }),
      onClear: () =>
        void run(`clear-${slot}`, async () => {
          await platform.music.artists.clearArtworkOverride({ artistId: artist.id, slot });

          return `Cleared ${name}`;
        }),
    }) satisfies Partial<ArtworkSlotProps>;

  const refresh = async (): Promise<string> => {
    const { queued } = await platform.music.artists.refreshArtwork({ artistId: artist.id });

    return queued ? "Artwork refresh queued" : "Artwork is already up to date";
  };

  return (
    <DialogContent title="Manage artwork" description={artist.name}>
      <div className="flex flex-col gap-7">
        <ArtworkSlot
          title="Portrait"
          hint="Square. JPEG, PNG, or WebP."
          preview={<ArtistAvatar artist={artist} className="size-20" />}
          {...slotProps("portrait", "portrait")}
        />
        <ArtworkSlot
          title="Cover banner"
          hint="Wide, 16:9. JPEG, PNG, or WebP."
          preview={
            <div
              className="aspect-video w-36 shrink-0 overflow-hidden rounded-sm"
              style={{ backgroundImage: placeholderGradient(artist.id) }}
            >
              {coverUrl === undefined || coverUrl === null ? null : (
                <img
                  src={sizedArtworkUrl(artSrc(coverUrl), 480)}
                  alt=""
                  className="size-full object-cover"
                  onError={() => markFailed(coverUrl)}
                />
              )}
            </div>
          }
          {...slotProps("cover", "banner")}
        />
      </div>

      <DialogFooter className="justify-between">
        <Button
          type="button"
          variant="secondary"
          size="sm"
          disabled={pending !== null}
          pending={pending === "refresh"}
          onClick={() => void run("refresh", refresh)}
        >
          <RefreshCwIcon aria-hidden />
          Refresh automatic artwork
        </Button>
        <DialogClose render={<Button variant="ghost" type="button" size="sm" />}>Done</DialogClose>
      </DialogFooter>
    </DialogContent>
  );
}

interface ArtworkSlotProps {
  readonly title: string;
  readonly hint: string;
  readonly preview: ReactNode;
  /** What the buttons call the image, such as `portrait`. */
  readonly name: string;
  readonly source: ArtistArtworkSource | null;
  readonly pending: "upload" | "clear" | null;
  readonly busy: boolean;
  readonly onUpload: (file: File) => void;
  readonly onClear: () => void;
}

/** One of the artist's images: how it looks, where it came from, and how to replace or clear it. */
function ArtworkSlot({
  title,
  hint,
  preview,
  name,
  source,
  pending,
  busy,
  onUpload,
  onClear,
}: ArtworkSlotProps) {
  const input = useRef<HTMLInputElement>(null);
  const manual = source === "manual";

  return (
    <div className="flex flex-col gap-4 sm:flex-row sm:items-center">
      <div className="flex w-36 shrink-0 justify-center">{preview}</div>
      <div className="flex min-w-0 grow flex-col gap-2">
        <div className="flex flex-wrap items-baseline gap-2">
          <span className="font-sans text-base/sm font-semibold text-text">{title}</span>
          <span className="font-mono text-xs/xs text-text-muted">
            {source === null ? "None" : SOURCE_LABELS[source]}
          </span>
        </div>
        <p className="font-sans text-sm/xs text-text-muted">{hint}</p>
        <div className="flex flex-wrap items-center gap-2 pt-0.5">
          <input
            ref={input}
            type="file"
            accept="image/jpeg,image/png,image/webp"
            hidden
            onChange={(event) => {
              const file = event.target.files?.[0];

              event.target.value = "";

              if (file !== undefined) onUpload(file);
            }}
          />
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            pending={pending === "upload"}
            onClick={() => input.current?.click()}
          >
            <UploadIcon aria-hidden />
            {manual ? `Replace ${name}` : `Upload ${name}`}
          </Button>
          {manual ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              pending={pending === "clear"}
              onClick={onClear}
            >
              <Trash2Icon aria-hidden />
              {`Clear ${name}`}
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
