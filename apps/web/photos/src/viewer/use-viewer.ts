import type { ListFailure } from "@lar-media/photos-core/photo-list";
import { guardRouteImport } from "@lar-media/ui/lib/stale-build";
import { useEffect, useState } from "react";

/** The viewer is code of its own, which the first look at the photos doesn't wait for. */
const loadViewer = guardRouteImport(() => import("./viewer"));

type ViewerModule = Awaited<ReturnType<typeof loadViewer>>;

/** The viewer once its code is here, and why the open photo has none. */
interface LoadedViewer {
  readonly Viewer: ViewerModule["Viewer"] | null;
  readonly failure: ListFailure | null;
}

interface Loaded extends LoadedViewer {
  /** The photo that was open when the load began. */
  readonly photo: string | undefined;
}

const NOT_YET: Loaded = { Viewer: null, failure: null, photo: undefined };

/**
 * Loads the viewer once a screen's photos are drawn, so the first of them opens at once, or as soon
 * as one is open. A load that failed is tried again when a photo opens.
 *
 * @param drawn - Whether the screen shows photos.
 * @param photo - The id of the open photo.
 */
export const useViewer = (drawn: boolean, photo: string | undefined): LoadedViewer => {
  const [loaded, setLoaded] = useState(NOT_YET);
  const [asked, setAsked] = useState(0);
  const isNeeded = loaded.Viewer === null && (drawn || photo !== undefined);

  useEffect(() => {
    if (!isNeeded) return undefined;

    let left = false;

    const load = async (): Promise<void> => {
      try {
        const { Viewer } = await loadViewer();

        if (!left) setLoaded({ Viewer, failure: null, photo });
      } catch {
        const retry = (): void => {
          setLoaded(NOT_YET);
          setAsked((count) => count + 1);
        };

        if (!left) {
          setLoaded({
            Viewer: null,
            photo,
            failure: { kind: "trouble", message: "The photo didn't open", retry },
          });
        }
      }
    };

    void load();

    return () => {
      left = true;
    };
  }, [isNeeded, photo, asked]);

  const isForOpen = photo !== undefined && loaded.photo === photo;

  return { Viewer: loaded.Viewer, failure: isForOpen ? loaded.failure : null };
};
