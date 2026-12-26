/** What `loading` resolves to, or null when it fails or takes longer than `waitMs`. */
export const inTime = async <A>(loading: Promise<A>, waitMs: number): Promise<A | null> => {
  let timer: ReturnType<typeof setTimeout> | undefined;

  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), waitMs);
  });

  try {
    return await Promise.race([loading, late]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
};
