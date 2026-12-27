import { useEffect, useRef } from "react";

/** How far below the page a list's end is when the rest of it starts to load. */
const AHEAD = "600px";

/** Goes after the rows of a list, and loads more of them as its end comes near the page. */
export function MoreOnView({ load }: { readonly load: () => void }) {
  const end = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (end.current === null) return undefined;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) load();
      },
      { rootMargin: AHEAD },
    );

    observer.observe(end.current);

    return () => observer.disconnect();
  }, [load]);

  return <div ref={end} aria-hidden className="h-px" />;
}
