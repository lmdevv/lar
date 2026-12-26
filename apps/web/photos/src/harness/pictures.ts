/**
 * A handful of drawn landscapes that stand in for photos. Each tile gets its own image file, so the
 * browser decodes it as it does a real thumbnail, though the bytes come with the tile.
 */
import { rgbaToThumbHash } from "thumbhash";

/** A picture tiles are made from. */
export interface Picture {
  /** The size of the photo it stands in for. */
  readonly width: number;
  readonly height: number;
  readonly blur: string;
  /** Its JPEG file as a data address that takes more base64 after it. */
  readonly address: string;
}

const SIZES = [
  { width: 4032, height: 3024 },
  { width: 3024, height: 4032 },
  { width: 1920, height: 1080 },
  { width: 3000, height: 3000 },
  { width: 9000, height: 2400 },
] as const;

const HUES = [205, 28, 262, 150, 340, 48];

/** A thumbnail's shorter side. */
const SHORT_SIDE = 360;

const BLUR_SIDE = 32;

const contextOf = (canvas: OffscreenCanvas): OffscreenCanvasRenderingContext2D => {
  const context = canvas.getContext("2d");

  if (context === null) throw new Error("This browser draws no canvas");

  return context;
};

const drawLandscape = (width: number, height: number, hue: number): OffscreenCanvas => {
  const canvas = new OffscreenCanvas(width, height);
  const context = contextOf(canvas);
  const sky = context.createLinearGradient(0, 0, 0, height);

  sky.addColorStop(0, `hsl(${hue} 65% 42%)`);
  sky.addColorStop(0.7, `hsl(${hue + 30} 75% 78%)`);
  context.fillStyle = sky;
  context.fillRect(0, 0, width, height);
  context.fillStyle = `hsl(${hue + 50} 90% 90%)`;
  context.beginPath();
  context.arc(width * 0.7, height * 0.36, height * 0.08, 0, Math.PI * 2);
  context.fill();

  for (const [index, depth] of [0.55, 0.68, 0.82].entries()) {
    context.fillStyle = `hsl(${hue + 10} ${30 + index * 8}% ${44 - index * 13}%)`;
    context.beginPath();
    context.moveTo(0, height);

    for (let x = 0; x <= width; x += 4) {
      const wave = Math.sin(x / (70 + index * 25) + hue) + Math.sin(x / (23 + index * 9)) * 0.4;

      context.lineTo(x, height * (depth + wave * 0.05));
    }

    context.lineTo(width, height);
    context.fill();
  }

  return canvas;
};

const blurOf = (picture: OffscreenCanvas): string => {
  const scale = BLUR_SIDE / Math.max(picture.width, picture.height);
  const width = Math.max(1, Math.round(picture.width * scale));
  const height = Math.max(1, Math.round(picture.height * scale));
  const context = contextOf(new OffscreenCanvas(width, height));

  context.drawImage(picture, 0, 0, width, height);

  const { data } = context.getImageData(0, 0, width, height);

  return btoa(String.fromCharCode(...rgbaToThumbHash(width, height, data)));
};

/** Three bytes make four base64 characters, so a file of whole threes needs no padding at its end. */
const BASE64_BYTES = 3;

const addressOf = async (file: Blob): Promise<string> => {
  const bytes = new Uint8Array(Math.ceil(file.size / BASE64_BYTES) * BASE64_BYTES);

  bytes.set(new Uint8Array(await file.arrayBuffer()));

  return `data:image/jpeg;base64,${bytes.toBase64()}`;
};

/** Draws every picture: each hue in each shape. */
export const drawPictures = (): Promise<ReadonlyArray<Picture>> =>
  Promise.all(
    SIZES.flatMap(({ width, height }) =>
      HUES.map(async (hue) => {
        const scale = SHORT_SIDE / Math.min(width, height);
        const canvas = drawLandscape(Math.round(width * scale), Math.round(height * scale), hue);
        const file = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.8 });

        return { width, height, blur: blurOf(canvas), address: await addressOf(file) };
      }),
    ),
  );
