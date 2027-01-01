import {
  announcementOf,
  measureOf,
  notUploadedOf,
  outcomeOf,
  stateOf,
} from "@lar-media/photos-core/upload-words";
import { Button } from "@lar-media/ui/components/button";
import { ProgressRing } from "@lar-media/ui/components/progress-ring";
import { cn } from "@lar-media/ui/lib/utils";
import { Link } from "@tanstack/react-router";
import {
  CheckIcon,
  ChevronDownIcon,
  CloudOffIcon,
  SquareIcon,
  TriangleAlertIcon,
  UploadIcon,
  XIcon,
} from "lucide-react";
import { useId, useState } from "react";

import { useOnTimeline } from "@/shell/on-timeline";
import { IconAction } from "@/view/icon-action";

import { reasonsOf } from "./progress-words";
import type { Reason } from "./progress-words";
import type { Progress, Uploads } from "./uploads";

/** How much of the ring turns while nothing has been sent that it could show. */
const TURNING = 0.25;

/** Files that were not uploaded for one reason. */
function NotUploadedFor({ why, names, more }: Reason) {
  return (
    <section aria-label={why}>
      <p className="font-semibold">{why}</p>
      <ul className="text-text-muted">
        {names.map((name, nth) => (
          <li key={`${nth} ${name}`} title={name} className="truncate">
            {name}
          </li>
        ))}
        {more === null ? null : <li>{more}</li>}
      </ul>
    </section>
  );
}

function Sign({ progress }: { readonly progress: Progress }) {
  const { going, away, failed, uploaded, had, restored } = progress;

  if (!going) {
    if (failed > 0) {
      return (
        <TriangleAlertIcon className="size-5 shrink-0 text-danger" strokeWidth={1.75} aria-hidden />
      );
    }

    return uploaded + had + restored > 0 ? (
      <CheckIcon className="size-5 shrink-0 text-success" strokeWidth={2} aria-hidden />
    ) : (
      <UploadIcon className="size-5 shrink-0 text-text-muted" strokeWidth={1.75} aria-hidden />
    );
  }

  const Icon = away ? CloudOffIcon : UploadIcon;
  const share = measureOf(progress);

  return (
    <ProgressRing
      label={share === null ? undefined : "Uploading"}
      value={share ?? TURNING}
      spinning={share === null}
      thickness={6}
      className="size-8"
    >
      <Icon className="size-3.5" strokeWidth={2} aria-hidden />
    </ProgressRing>
  );
}

/** Tells the page how high the status is, so that messages can stand above it. */
const measure = (status: HTMLElement) => {
  const { style } = document.documentElement;

  const sizes = new ResizeObserver(() => {
    style.setProperty("--upload-status-height", `${status.offsetHeight}px`);
  });

  sizes.observe(status);

  return () => {
    sizes.disconnect();
    style.removeProperty("--upload-status-height");
  };
};

/**
 * How the uploads go, with the files that were not uploaded in a list above that opens. On another
 * screen than the timeline, such as an album, it says that they go there, and leads to them.
 */
function StatusCard({
  uploads,
  progress,
}: {
  readonly uploads: Uploads;
  readonly progress: Progress;
}) {
  const { going, failed, failures, uploaded, restored } = progress;
  const isTimeline = useOnTimeline();
  const [chosen, setChosen] = useState<boolean | null>(null);
  const list = useId();
  const reasons = reasonsOf(progress);
  // What failed stands out once nothing goes any more.
  const isOpen = reasons.length > 0 && (chosen ?? (!going && failed > 0));

  const tryAgain = (): void => {
    setChosen(null);
    uploads.tryAgain();
  };

  return (
    // It leaves room above it for a message, and the list scrolls in what is left.
    <section
      ref={measure}
      aria-label="Uploads"
      data-slot="upload-status"
      className="fixed bottom-[max(1rem,env(safe-area-inset-bottom))] left-[max(1rem,env(safe-area-inset-left))] z-20 flex max-h-[calc(100svh-9rem)] max-w-[min(22.5rem,calc(100vw-2rem))] flex-col overflow-hidden rounded-card bg-surface-raised text-label/label font-medium shadow-overlay"
    >
      {isOpen ? (
        <div
          id={list}
          className="flex max-h-72 min-h-0 flex-col gap-3 overflow-y-auto border-b border-hairline px-4 py-3"
        >
          {reasons.map((reason, nth) => (
            <NotUploadedFor key={`${nth} ${reason.why}`} {...reason} />
          ))}
          {failures.some(({ again }) => again) ? (
            <Button variant="subtle" size="xs" className="self-start" onClick={tryAgain}>
              Try again
            </Button>
          ) : null}
        </div>
      ) : null}
      <div className="flex shrink-0 items-start">
        <div className="flex min-w-0 flex-1 flex-wrap items-center">
          <div className="flex min-h-12 min-w-0 flex-auto items-center gap-2.5 py-1.5 pl-3">
            <Sign progress={progress} />
            <span className="min-w-0 pr-1 tabular-nums">
              {going ? stateOf(progress) : outcomeOf(progress)}
            </span>
          </div>
          {!isTimeline && (going || uploaded + restored > 0) ? (
            <Link
              to="/"
              className="flex min-h-10 items-center rounded-pill px-3 underline underline-offset-4 transition-colors hover:bg-text/10"
            >
              To your timeline
            </Link>
          ) : null}
          {reasons.length === 0 ? null : (
            <button
              type="button"
              aria-expanded={isOpen}
              aria-controls={list}
              onClick={() => setChosen(!isOpen)}
              className={cn(
                "flex min-h-10 cursor-pointer items-center gap-1 rounded-pill px-3 text-left transition-colors hover:bg-text/10",
                failed > 0 ? "text-danger" : "text-text-muted",
              )}
            >
              {notUploadedOf(progress)}
              <ChevronDownIcon
                className={cn("size-4 shrink-0 transition-transform", !isOpen && "rotate-180")}
                strokeWidth={1.75}
                aria-hidden
              />
            </button>
          )}
        </div>
        <IconAction
          name={going ? "Stop uploading" : "Close"}
          icon={going ? SquareIcon : XIcon}
          onPress={going ? uploads.stop : uploads.clear}
          className={cn("mt-1 mr-1", going && "[&_svg]:size-4 [&_svg]:fill-current")}
        />
      </div>
    </section>
  );
}

/**
 * How the uploads go, in a corner of every screen: how many files are through, which were not
 * uploaded and why, and the way to stop. Once all is over it says what became of them, until the
 * person closes it.
 */
export function UploadStatus({
  uploads,
  progress,
}: {
  readonly uploads: Uploads;
  readonly progress: Progress | null;
}) {
  return (
    <>
      <p role="status" className="sr-only">
        {progress === null ? "" : announcementOf(progress)}
      </p>
      {progress === null ? null : <StatusCard uploads={uploads} progress={progress} />}
    </>
  );
}
