import { onDemand } from "@/view/on-demand";

/** The dialog that puts photos in an album. */
export const AddToAlbum = onDemand(async () => (await import("./add-to-album")).AddToAlbum);
