import type { PictureFile } from "@lar-media/photos-core/tile";
import type { PictureFailure } from "@lar-media/photos-core/tries";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { isFree, makeSender } from "./sending";
import type { Packed, Parcel, Phone, Purpose, Sending } from "./sending";

const fileOf = (photoId: string): PictureFile => ({
  photoId,
  version: "1",
  rendition: "original",
  seal: "seal",
});

const parcel: Parcel = {
  photo: { file: fileOf("photo"), name: "IMG_1.HEIC", bytes: 300 },
  clip: { file: fileOf("clip"), name: "IMG_1.MOV", bytes: 200 },
  isVideo: false,
};

/** A phone and a server that do as they are told, and what came of them. */
const setUp = ({
  isAllowed = true,
  failing = [],
  room = 1000,
  passes = true,
  canOpenSheet = true,
  length = 300,
}: {
  readonly isAllowed?: boolean;
  /** Why each load fails, in their order; the ones after them come. */
  readonly failing?: ReadonlyArray<PictureFailure>;
  /** How many bytes still fit on the phone. */
  readonly room?: number;
  /** Whether there is a pass from the start. */
  readonly passes?: boolean;
  /** Whether iOS shows the share sheet. */
  readonly canOpenSheet?: boolean;
  /** How many bytes the photo's file has. */
  readonly length?: number;
} = {}) => {
  const left = [...failing];
  const folders = new Set<object>();
  const asked: Array<string> = [];
  const doubted: Array<string> = [];
  const handed: Array<{ how: "save"; packed: Packed; folders: number }> = [];
  const shared: Array<ReadonlyArray<string>> = [];
  let why: PictureFailure = "unavailable";
  let pass = passes ? 1 : 0;
  let close: (() => void) | null = null;
  let onLoad: (() => void) | null = null;
  let onRoom: (() => void) | null = null;
  let onOpen: (() => void) | null = null;
  let onSave: (() => void) | null = null;

  const phone: Phone = {
    askToAdd: async () => isAllowed,
    save: async (packed) => {
      onSave?.();
      handed.push({ how: "save", packed, folders: folders.size });
    },
    hasRoom: async (bytes) => {
      onRoom?.();

      return bytes < room;
    },
    share: async (files, signal) => {
      onOpen?.();

      if (!canOpenSheet) throw new Error("iOS shows no sheet");

      shared.push(files);

      return new Promise((resolve) => {
        close = resolve;
        signal.addEventListener("abort", () => resolve());
      });
    },
    makeRoom: () => {
      const folder = {};

      folders.add(folder);

      return {
        load: async (address, name, signal, onBytes) => {
          const next = left.shift();
          const all = address.startsWith("clip") ? 200 : length;

          asked.push(address);

          // The server says in 13 bytes that there is no such file.
          if (next === "gone") onBytes(13, 13);
          else onBytes(all / 2, all);

          onLoad?.();

          if (next !== undefined) {
            why = next;

            throw new Error(next);
          }

          return `phone/${name}`;
        },
        clear: () => void folders.delete(folder),
      };
    },
    clearAll: () => folders.clear(),
  };

  const sender = makeSender(phone, {
    addressOf: ({ photoId }) => (pass === 0 ? null : `${photoId}?pass=${pass}`),
    whyFailed: async (address) => {
      doubted.push(address);

      return why;
    },
    renewPass: async () => {
      pass += 1;
    },
  });

  const seen: Array<Sending> = [];

  sender.see("photo", false);
  sender.subscribe(() => seen.push(sender.getSnapshot()));

  return {
    sender,
    seen,
    folders,
    asked,
    doubted,
    handed,
    shared,
    /** Leaves a folder behind, as an app that was killed does. */
    litter: () => void folders.add({}),
    closeSheet: () => close?.(),
    /** Does something as a file is loaded, which the load does not hear of. */
    whenLoading: (act: () => void) => {
      onLoad = act;
    },
    /** Does something as the share sheet is asked for, before it opens or does not. */
    whenOpening: (act: () => void) => {
      onOpen = act;
    },
    /** Does something as the phone saves the files. */
    whenSaving: (act: () => void) => {
      onSave = act;
    },
    /** Does something as the phone is asked for room. */
    whenAskedForRoom: (act: () => void) => {
      onRoom = act;
    },
  };
};

const settle = () => vi.runAllTimersAsync();

describe("a photo on its way out of the app", () => {
  beforeEach(() => void vi.useFakeTimers());

  afterEach(() => void vi.useRealTimers());

  it("is saved with both its files, which are gone from the app after", async () => {
    const { sender, seen, folders, handed } = setUp();

    sender.send("save", parcel);
    await settle();

    expect(handed).toEqual([
      {
        how: "save",
        packed: { photo: "phone/IMG_1.HEIC", clip: "phone/IMG_1.MOV", isVideo: false },
        folders: 1,
      },
    ]);

    expect(folders.size).toBe(0);
    expect(sender.getSnapshot()).toEqual({ kind: "saved" });

    expect(seen.flatMap((each) => (each.kind === "loading" ? [each.percent] : []))).toEqual([
      0, 30, 80,
    ]);
  });

  it("stays on the phone as long as the share sheet is open, and no longer", async () => {
    const { sender, folders, closeSheet } = setUp();

    sender.send("share", parcel);
    await settle();

    expect(sender.getSnapshot()).toEqual({ kind: "handing", purpose: "share" });
    expect(folders.size).toBe(1);

    closeSheet();
    await settle();

    expect(sender.getSnapshot()).toEqual({ kind: "idle" });
    expect(folders.size).toBe(0);
  });

  it("loads nothing when the person lets the app add no photos, and still shares", async () => {
    const { sender, asked } = setUp({ isAllowed: false });

    sender.send("save", parcel);
    await settle();

    expect(sender.getSnapshot()).toEqual({ kind: "refused" });
    expect(asked).toEqual([]);

    sender.send("share", parcel);
    await settle();

    expect(sender.getSnapshot()).toEqual({ kind: "handing", purpose: "share" });
  });

  it("goes on with a new pass when the last one ended", async () => {
    const { sender, asked, doubted } = setUp({ failing: ["refused", "refused"] });

    sender.send("save", parcel);
    await settle();

    expect(asked).toEqual(["photo?pass=1", "photo?pass=2", "photo?pass=3", "clip?pass=3"]);
    expect(doubted).toEqual(["photo?pass=1", "photo?pass=2"]);
    expect(sender.getSnapshot()).toEqual({ kind: "saved" });
  });

  it("fails after its tries, leaves nothing behind, and goes again when asked", async () => {
    const { sender, folders, handed } = setUp({
      failing: ["gone", "gone", "gone", "gone"],
    });

    sender.send("save", parcel);
    await settle();

    expect(sender.getSnapshot()).toEqual({
      kind: "failed",
      purpose: "save",
      parcel,
      obstacle: "files",
    });
    expect(folders.size).toBe(0);
    expect(handed).toEqual([]);

    sender.send("save", parcel);
    await settle();

    expect(sender.getSnapshot()).toEqual({ kind: "saved" });
  });

  it("ends with the session, between two tries too, and hands over nothing", async () => {
    const { sender, folders, handed, asked } = setUp({ failing: ["unavailable"] });

    sender.send("save", parcel);
    await vi.advanceTimersByTimeAsync(500);
    sender.stop();
    await settle();

    expect(sender.getSnapshot()).toEqual({ kind: "idle" });
    expect(asked).toHaveLength(1);
    expect(folders.size).toBe(0);
    expect(handed).toEqual([]);
  });

  it("hands over nothing that came just as the session ended", async () => {
    const { sender, handed, folders, asked, whenLoading } = setUp();

    whenLoading(() => {
      if (asked.length === 2) sender.stop();
    });
    sender.send("save", parcel);
    await settle();

    expect(asked).toHaveLength(2);
    expect(handed).toEqual([]);
    expect(folders.size).toBe(0);
  });

  it("asks for no clip when the session ended as the photo came", async () => {
    const { sender, asked, folders, whenLoading } = setUp();

    whenLoading(() => sender.stop());
    sender.send("save", parcel);
    await settle();

    expect(asked).toEqual(["photo?pass=1"]);
    expect(folders.size).toBe(0);
  });

  it("asks the server nothing when the session ended as the phone was asked for room", async () => {
    const { sender, asked, doubted, folders, whenAskedForRoom } = setUp({
      failing: ["unavailable"],
    });

    whenAskedForRoom(() => sender.stop());
    sender.send("save", parcel);
    await settle();

    expect(asked).toHaveLength(1);
    expect(doubted).toEqual([]);
    expect(folders.size).toBe(0);
  });

  it("closes the share sheet with the session, and deletes what it showed", async () => {
    const { sender, folders } = setUp();

    sender.send("share", parcel);
    await settle();
    expect(folders.size).toBe(1);
    sender.stop();
    await settle();

    expect(folders.size).toBe(0);
    expect(sender.getSnapshot()).toEqual({ kind: "idle" });
  });

  it("says that the share sheet did not open, and lets another photo go", async () => {
    const { sender, folders } = setUp({ canOpenSheet: false });

    sender.send("share", parcel);
    await settle();

    expect(sender.getSnapshot()).toEqual({
      kind: "failed",
      purpose: "share",
      parcel,
      obstacle: "phone",
    });
    expect(folders.size).toBe(0);
    sender.send("save", parcel);
    await settle();
    expect(sender.getSnapshot()).toEqual({ kind: "saved" });
  });

  it("loads nothing again on a phone that has no room for it", async () => {
    const { sender, asked, doubted, folders } = setUp({
      failing: ["unreadable", "unreadable", "unreadable"],
      room: 300,
    });

    sender.send("save", parcel);
    await settle();

    expect(asked).toEqual(["photo?pass=1"]);
    expect(doubted).toEqual([]);
    expect(folders.size).toBe(0);
    expect(sender.getSnapshot()).toMatchObject({ kind: "failed", obstacle: "room" });
  });

  it("gets a pass first when there is none yet", async () => {
    const { sender, asked } = setUp({ passes: false });

    sender.send("save", parcel);
    await settle();

    expect(asked).toEqual(["photo?pass=1", "clip?pass=1"]);
    expect(sender.getSnapshot()).toEqual({ kind: "saved" });
  });

  it("keeps the buttons off from the question on until it has gone", async () => {
    const { sender, seen } = setUp();

    sender.send("save", parcel);
    await settle();

    expect(seen.map((each) => [each.kind, isFree(each)])).toEqual([
      ["asking", false],
      ["loading", false],
      ["loading", false],
      ["loading", false],
      ["handing", false],
      ["saved", true],
    ]);
  });

  it("goes alone: another one waits for the person to ask again", async () => {
    const { sender, handed, shared, closeSheet } = setUp();

    sender.send("share", parcel);
    sender.send("save", parcel);
    await settle();
    closeSheet();
    await settle();

    expect(shared).toHaveLength(1);
    expect(handed).toEqual([]);
  });

  it("is shared as a Live Photo with both its files, and as a photo with its one", async () => {
    const { sender, shared, closeSheet } = setUp();

    sender.send("share", parcel);
    await settle();
    closeSheet();
    await settle();
    sender.send("share", { ...parcel, clip: null });
    await settle();

    expect(shared).toEqual([["phone/IMG_1.HEIC", "phone/IMG_1.MOV"], ["phone/IMG_1.HEIC"]]);
  });

  it("counts no part of a file that has no bytes", async () => {
    const { sender, seen } = setUp({ length: 0 });

    sender.send("share", { ...parcel, photo: { ...parcel.photo, bytes: 0 }, clip: null });
    await settle();

    expect(seen).toEqual([
      { kind: "loading", purpose: "share", percent: 0 },
      { kind: "handing", purpose: "share" },
    ]);
  });

  it("takes the answer that there is no such file for no part of it", async () => {
    const { sender, seen } = setUp({ failing: ["gone", "gone", "gone", "gone"] });

    sender.send("share", parcel);
    await settle();

    expect(seen).toEqual([
      { kind: "loading", purpose: "share", percent: 0 },
      { kind: "failed", purpose: "share", parcel, obstacle: "files" },
    ]);
  });

  it("leaves nothing on the phone once the session ends, whatever was there", async () => {
    const { sender, folders, litter } = setUp();

    litter();
    sender.send("share", parcel);
    await settle();
    sender.end();
    await settle();

    expect(folders.size).toBe(0);
    expect(sender.getSnapshot()).toEqual({ kind: "idle" });
  });
});

const IDLE: Sending = { kind: "idle" };

/** Sends the photo, whose first try fails, and stops between its tries. */
const midway = async (purpose: Purpose) => {
  const all = setUp({ failing: ["unavailable"] });

  all.sender.send(purpose, parcel);
  await vi.advanceTimersByTimeAsync(500);
  expect(all.sender.getSnapshot()).toMatchObject({ kind: "loading", purpose });

  return all;
};

/** Sends the photo, and every try fails. */
const failed = async (purpose: Purpose) => {
  const all = setUp({ failing: ["gone", "gone", "gone", "gone"] });

  all.sender.send(purpose, parcel);
  await settle();
  expect(all.sender.getSnapshot()).toMatchObject({ kind: "failed", purpose });

  return all;
};

describe("a photo on its way out as the person goes on", () => {
  beforeEach(() => void vi.useFakeTimers());

  afterEach(() => void vi.useRealTimers());

  it.each([
    { begin: midway, photo: "other" },
    { begin: midway, photo: null },
    { begin: failed, photo: "other" },
    { begin: failed, photo: null },
  ])("ends without words when it was to be shared: $begin.name, $photo", async (one) => {
    const { sender, seen, shared, folders } = await one.begin("share");
    const count = seen.length;

    sender.see(one.photo, false);
    await settle();

    expect(seen.slice(count)).toEqual([IDLE]);
    expect(shared).toEqual([]);
    expect(folders.size).toBe(0);
  });

  it("goes on while the person stays on the photo", async () => {
    const { sender, shared } = await midway("share");

    sender.see("photo", false);
    await settle();

    expect(shared).toHaveLength(1);
  });

  it.each(["other", null])(
    "goes on when it is saved, and can be tried again: %s",
    async (photo) => {
      const saving = await midway("save");

      saving.sender.see(photo, false);
      await settle();
      expect(saving.handed).toHaveLength(1);
      expect(saving.sender.getSnapshot()).toEqual({ kind: "saved" });

      const { sender } = await failed("save");

      sender.see(photo, false);
      expect(sender.getSnapshot()).toMatchObject({ kind: "failed", purpose: "save" });
    },
  );

  it("keeps an open share sheet over another photo, and closes it with the viewer", async () => {
    const { sender, folders } = setUp();

    sender.send("share", parcel);
    await settle();
    sender.see("other", false);
    await settle();
    expect(sender.getSnapshot()).toEqual({ kind: "handing", purpose: "share" });
    expect(folders.size).toBe(1);

    sender.see(null, false);
    await settle();
    expect(sender.getSnapshot()).toEqual(IDLE);
    expect(folders.size).toBe(0);
  });

  it("opens the share sheet only once the pages rest, and not over the next photo", async () => {
    const back = setUp();

    back.sender.see("photo", true);
    back.sender.send("share", parcel);
    await vi.advanceTimersByTimeAsync(5000);
    expect(back.sender.getSnapshot()).toMatchObject({ kind: "loading" });
    expect(back.shared).toEqual([]);

    back.sender.see("photo", false);
    await settle();
    expect(back.shared).toHaveLength(1);

    const on = setUp();

    on.sender.see("photo", true);
    on.sender.send("share", parcel);
    await vi.advanceTimersByTimeAsync(5000);
    on.sender.see("other", true);
    await vi.advanceTimersByTimeAsync(0);
    expect(on.folders.size).toBe(0);
    on.sender.see("other", false);
    await settle();
    expect(on.sender.getSnapshot()).toEqual(IDLE);
    expect(on.shared).toEqual([]);
  });

  it("ends a share whose pages never say that they rest, and a save does not wait", async () => {
    const { sender, shared, folders, handed } = setUp();

    sender.see("photo", true);
    sender.send("share", parcel);
    await settle();
    expect(sender.getSnapshot()).toMatchObject({ kind: "failed", obstacle: "phone" });
    expect(shared).toEqual([]);
    expect(folders.size).toBe(0);

    sender.send("save", parcel);
    await vi.advanceTimersByTimeAsync(0);
    expect(handed).toHaveLength(1);
  });

  it("says nothing of a sheet that did not open once the person is at another photo", async () => {
    const { sender, seen, whenOpening } = setUp({ canOpenSheet: false });

    whenOpening(() => sender.see("other", false));
    sender.send("share", parcel);
    await settle();

    expect(seen.at(-2)).toEqual({ kind: "handing", purpose: "share" });
    expect(seen.at(-1)).toEqual(IDLE);
  });

  it("is saved though it goes, and the person too, as the phone saves it", async () => {
    const { sender, handed, whenSaving } = setUp();

    whenSaving(() => {
      sender.lose("photo");
      sender.see(null, false);
    });
    sender.send("save", parcel);
    await settle();

    expect(handed).toHaveLength(1);
    expect(sender.getSnapshot()).toEqual({ kind: "saved" });
  });

  it("offers nothing of a photo that went as its sheet did not open", async () => {
    const { sender, whenOpening } = setUp({ canOpenSheet: false });

    whenOpening(() => sender.lose("photo"));
    sender.send("share", parcel);
    await settle();

    expect(sender.getSnapshot()).toEqual(IDLE);
  });

  it.each([
    { begin: midway, purpose: "save" },
    { begin: midway, purpose: "share" },
    { begin: failed, purpose: "save" },
    { begin: failed, purpose: "share" },
  ] as const)("ends at once when the photo is gone: $begin.name, $purpose", async (one) => {
    const { sender, asked, folders } = await one.begin(one.purpose);
    const count = asked.length;

    sender.lose("other");
    expect(sender.getSnapshot()).not.toEqual(IDLE);

    sender.lose("photo");
    await settle();
    expect(sender.getSnapshot()).toEqual(IDLE);
    expect(asked).toHaveLength(count);
    expect(folders.size).toBe(0);
  });

  it("wakes nobody when nothing is on its way", async () => {
    const { sender, seen, closeSheet } = setUp();

    sender.send("share", parcel);
    await settle();
    closeSheet();
    await settle();

    const count = seen.length;

    for (const photo of ["other", "photo", null]) sender.see(photo, false);

    sender.lose("photo");
    expect(seen).toHaveLength(count);
  });

  it("is not saved when it goes as iOS asks the person", async () => {
    const { sender, asked } = setUp();

    sender.send("save", parcel);
    sender.lose("photo");
    await settle();

    expect(asked).toEqual([]);
    expect(sender.getSnapshot()).toEqual(IDLE);
  });

  it("stays in the share sheet, and saved, when it goes after the phone has it", async () => {
    const { sender, folders, closeSheet } = setUp();

    sender.send("share", parcel);
    await settle();
    sender.lose("photo");
    await settle();
    expect(sender.getSnapshot()).toEqual({ kind: "handing", purpose: "share" });
    expect(folders.size).toBe(1);
    closeSheet();
    await settle();

    sender.send("save", parcel);
    await settle();
    sender.lose("photo");
    expect(sender.getSnapshot()).toEqual({ kind: "saved" });
  });
});
