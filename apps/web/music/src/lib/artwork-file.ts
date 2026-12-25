const IMAGE_TYPES: ReadonlySet<string> = new Set(["image/jpeg", "image/png", "image/webp"]);

const MIB = 1024 * 1024;

/**
 * Why `file` can't be uploaded as artwork, from what the browser knows without reading it, or
 * null. A file whose type the browser doesn't know passes, for the server to judge its bytes.
 */
export const artworkFileProblem = (
  file: Pick<File, "size" | "type">,
  maxBytes: number,
): string | null => {
  if (file.size === 0 || (file.type !== "" && !IMAGE_TYPES.has(file.type))) {
    return "Choose a JPEG, PNG, or WebP image.";
  }

  return file.size > maxBytes ? `Choose an image of ${String(maxBytes / MIB)} MB or less.` : null;
};

/** `file`'s bytes in base64. The browser encodes them off the main thread. */
export const base64Of = async (file: Blob): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();

    reader.addEventListener("loadend", () => {
      const { result } = reader;

      if (result === null || result instanceof ArrayBuffer) {
        reject(new Error("Couldn't read this file."));
      } else {
        resolve(result.slice(result.indexOf(",") + 1));
      }
    });
    reader.readAsDataURL(file);
  });
