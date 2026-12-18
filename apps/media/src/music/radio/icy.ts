interface Decoded {
  readonly audio: Uint8Array;
  readonly titles: ReadonlyArray<string>;
}

const titleOf = (bytes: Uint8Array): string | undefined => {
  const utf8 = new TextDecoder().decode(bytes);
  const text = utf8.includes("\ufffd") ? new TextDecoder("windows-1252").decode(bytes) : utf8;

  return /(?:^|;)\s*StreamTitle='(.*?)';/isu.exec(text)?.[1]?.trim();
};

/**
 * One decoder per connection. After each interval of audio a byte counts 16-byte
 * metadata blocks. The count, blocks and even UTF-8 characters can straddle reads.
 */
export const decoder = (interval: number | null): ((chunk: Uint8Array) => Decoded) => {
  if (interval === null) return (audio) => ({ audio, titles: [] });

  let audioLeft = interval;
  const block = new Uint8Array(255 * 16);
  let size = 0;
  let filled = 0;

  return (chunk) => {
    const audio = new Uint8Array(chunk.length);
    const titles: Array<string> = [];
    let written = 0;
    let start = 0;

    while (start < chunk.length) {
      if (audioLeft > 0) {
        const count = Math.min(audioLeft, chunk.length - start);

        audio.set(chunk.subarray(start, start + count), written);
        written += count;
        start += count;
        audioLeft -= count;
      } else if (size === 0) {
        size = (chunk[start] ?? 0) * 16;
        start += 1;

        if (size === 0) audioLeft = interval;
      } else {
        const count = Math.min(size - filled, chunk.length - start);

        block.set(chunk.subarray(start, start + count), filled);
        filled += count;
        start += count;

        if (filled === size) {
          const title = titleOf(block.subarray(0, size));

          if (title !== undefined) titles.push(title);
          size = 0;
          filled = 0;
          audioLeft = interval;
        }
      }
    }

    return { audio: audio.subarray(0, written), titles };
  };
};
