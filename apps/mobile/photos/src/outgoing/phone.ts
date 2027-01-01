import { requireNativeModule } from "expo";
import { Directory, File, Paths } from "expo-file-system";

import { clearFolder, clearPartial } from "./clear-folder";
import type { Phone } from "./sending";

/** The `PhotoExport` module (`PhotoExportModule.swift`). */
interface PhotoExport {
  readonly askToAdd: () => Promise<boolean>;
  readonly save: (files: {
    readonly file: string;
    readonly isVideo: boolean;
    readonly clip: string | null;
  }) => Promise<void>;
  readonly share: (files: ReadonlyArray<string>) => Promise<void>;
  readonly closeShare: () => Promise<void>;
  /** How many bytes still fit on the phone, with what iOS would clear for them. */
  readonly room: () => Promise<number>;
}

/** Where files wait that are on their way out of the app. iOS backs none of it up. */
const outgoing = (): Directory => new Directory(Paths.cache, "outgoing");

/**
 * The app's folder for what is there for a moment, where iOS loads a file until it is whole. Nothing
 * else in the app has iOS load files there: the uploads' session keeps its own elsewhere.
 */
const passing = (): Directory => new Directory(Paths.cache.parentDirectory.parentDirectory, "tmp");

/** Deletes every file on its way out, as those of an app that was killed meanwhile. */
export const clearOutgoing = (): void => {
  clearFolder(outgoing());
  clearPartial(passing());
};

/** A file's name as one name in a folder, which it may not be as it was put in. */
const nameIn = (name: string): string =>
  name.replaceAll(/[/\\:]/gu, "-").replace(/^\.+/u, "") || "photo";

/** The phone the app runs on. */
export const thisPhone = (): Phone => {
  const native = requireNativeModule<PhotoExport>("PhotoExport");
  const closeShare = (): void => void native.closeShare();
  let rooms = 0;

  return {
    askToAdd: native.askToAdd,
    save: ({ photo, clip, isVideo }) => native.save({ file: photo, isVideo, clip }),
    share: async (files, signal) => {
      signal.addEventListener("abort", closeShare);

      try {
        await native.share(files);
      } finally {
        signal.removeEventListener("abort", closeShare);
      }
    },
    hasRoom: async (bytes) => (await native.room()) > bytes,
    makeRoom: () => {
      rooms += 1;

      const folder = new Directory(outgoing(), `${Date.now()}-${rooms}`);
      let files = 0;

      return {
        load: async (address, name, signal, onBytes) => {
          files += 1;

          // A folder each, so two files of one name keep it.
          const own = new Directory(folder, String(files));

          own.create({ intermediates: true });

          const { uri } = await File.downloadFileAsync(address, new File(own, nameIn(name)), {
            signal,
            onProgress: ({ bytesWritten, totalBytes }) => onBytes(bytesWritten, totalBytes),
          });

          return uri;
        },
        clear: () => clearFolder(folder),
      };
    },
    clearAll: clearOutgoing,
  };
};
