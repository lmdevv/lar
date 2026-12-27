import { roomText } from "@lar-media/contracts/size-text";
import { usePlatform, usePlatformQuery } from "@lar-media/sdk/react";
import { cn } from "@lar-media/ui/lib/utils";
import { HardDriveIcon } from "lucide-react";

/**
 * How much room the person's photos take, of what an admin lets them. Nothing until the server has
 * said, and nothing for someone who has no photos and may add none.
 *
 * @param onlyOfLimit - Whether it is only for a person with a limit.
 */
export function RoomLine({ onlyOfLimit = false }: { readonly onlyOfLimit?: boolean }) {
  const { photos } = usePlatform();
  const room = usePlatformQuery(photos.vault.storage);

  if (room.status !== "success") return null;

  const { usedBytes, limitBytes } = room.data;

  if (onlyOfLimit && limitBytes === null) return null;

  if (limitBytes === 0 && usedBytes === 0) return null;

  return (
    <p
      className={cn(
        "flex items-center gap-1.5 text-label/label tabular-nums",
        limitBytes !== null && usedBytes >= limitBytes ? "text-danger" : "text-text-muted",
      )}
    >
      <HardDriveIcon className="size-4 shrink-0" strokeWidth={1.75} aria-hidden />
      <span className="sr-only">{"Your photos take "}</span>
      {roomText(room.data)}
    </p>
  );
}
