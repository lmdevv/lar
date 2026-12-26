import { PHOTO_EXTENSIONS } from "@lar-media/contracts/photos";
import { Button } from "@lar-media/ui/components/button";
import { UploadIcon } from "lucide-react";
import { useRef } from "react";

import { IconAction } from "@/view/icon-action";

import { pick } from "./pick";
import { useUploads } from "./uploads-provider";

/** What the browser's file picker offers. The kinds alone leave out some cameras' own files. */
const ACCEPT = ["image/*", "video/*", ...PHOTO_EXTENSIONS.map((each) => `.${each}`)].join(",");

/**
 * Opens the browser's file picker and uploads what is picked. It is not there for someone who may
 * not upload.
 *
 * @param kind - `icon` in a bar, or `button` in the middle of an empty screen.
 */
export function UploadButton({
  kind,
  className,
}: {
  readonly kind: "button" | "icon";
  readonly className?: string;
}) {
  const uploads = useUploads();
  const input = useRef<HTMLInputElement>(null);

  if (uploads === null) return null;

  const open = (): void => input.current?.click();

  return (
    <div className={className}>
      {kind === "icon" ? (
        <IconAction name="Upload" icon={UploadIcon} onPress={open} />
      ) : (
        <Button onClick={open}>
          <UploadIcon aria-hidden />
          Upload
        </Button>
      )}
      <input
        ref={input}
        type="file"
        multiple
        accept={ACCEPT}
        hidden
        onChange={({ currentTarget }) => {
          const picked = pick([...(currentTarget.files ?? [])]);

          uploads.add(() => [picked]);
          // So the same files can be picked again.
          currentTarget.value = "";
        }}
      />
    </div>
  );
}
