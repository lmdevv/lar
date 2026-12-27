import { describe, expect, it } from "vitest";

import { loadPhotoSeals, photoImagePath, photoRenditions, versionInAddress } from "./photo-seal";
import type { PhotoFile, PhotoSeals } from "./photo-seal";
import { TICKET_TEST_KEYS } from "./ticket-vectors";

const seals = async (keys: string): Promise<PhotoSeals> => {
  const loaded = await loadPhotoSeals(keys);

  if (!loaded.ok) throw loaded.error;

  return loaded.value;
};

const SESSION = "session1";

const thumb: PhotoFile = { photoId: "photo1", version: "batch-0001", rendition: "thumb" };

describe("a photo's seal", () => {
  it("is the same for the same file and session, and short", async () => {
    const { seal } = await seals(TICKET_TEST_KEYS.k1);
    const first = await seal(SESSION, thumb);

    expect(await seal(SESSION, thumb)).toBe(first);
    expect(first).toMatch(/^k1\.[\w-]{22}$/u);
  });

  it("opens that file for that session and nothing else", async () => {
    const { seal, opens } = await seals(TICKET_TEST_KEYS.k1);
    const given = await seal(SESSION, thumb);

    expect(await opens(given, SESSION, thumb)).toBe(true);

    const others: ReadonlyArray<readonly [string, PhotoFile]> = [
      ["session2", thumb],
      [SESSION, { ...thumb, photoId: "photo2" }],
      [SESSION, { ...thumb, version: "batch-0002" }],
      ...photoRenditions
        .filter((rendition) => rendition !== "thumb")
        .map((rendition) => [SESSION, { ...thumb, rendition }] as const),
    ];

    expect(await Promise.all(others.map(([session, file]) => opens(given, session, file)))).toEqual(
      others.map(() => false),
    );
  });

  it("refuses any other text", async () => {
    const { seal, opens } = await seals(TICKET_TEST_KEYS.k1);
    const given = await seal(SESSION, thumb);
    const texts = ["", ".", "k1.", "k9.x", `${given}A`, given.slice(0, -1), given.slice(3)];

    expect(await Promise.all(texts.map((text) => opens(text, SESSION, thumb)))).toEqual(
      texts.map(() => false),
    );
  });

  it("opens under every listed key while the keys rotate, and under no other", async () => {
    const [old, rotated, other] = await Promise.all([
      seals(TICKET_TEST_KEYS.k1),
      seals(TICKET_TEST_KEYS.rotated),
      seals(TICKET_TEST_KEYS.k2),
    ]);

    const given = await old.seal(SESSION, thumb);

    expect(await rotated.opens(given, SESSION, thumb)).toBe(true);
    expect(await rotated.seal(SESSION, thumb)).toMatch(/^k2\./u);
    expect(await other.opens(given, SESSION, thumb)).toBe(false);
  });

  it("goes in the photo's address, whose version is 0 while it has none", () => {
    const photo = {
      photoId: "photo1",
      rendition: "original",
      seal: "k1.s",
      ticket: "t1.a",
    } as const;

    expect(photoImagePath({ ...photo, version: "batch-0001" })).toBe(
      "/photos/image/photo1/batch-0001/original/k1.s?ticket=t1.a",
    );
    expect(photoImagePath({ ...photo, version: null })).toBe(
      `/photos/image/photo1/${versionInAddress(null)}/original/k1.s?ticket=t1.a`,
    );
    expect(photoImagePath({ ...photo, version: null, albumId: "album1" })).toMatch(
      /\?ticket=t1\.a&album=album1$/u,
    );
  });
});
