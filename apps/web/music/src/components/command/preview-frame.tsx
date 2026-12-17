import { Button } from "@/components/ui/button";
import { Keys } from "@lar-media/ui/components/keys";
import { cn } from "@/lib/utils";
import { ArrowLeftIcon } from "lucide-react";
import { useLayoutEffect } from "react";
import type { ReactNode } from "react";

import { HOTKEYS } from "@/lib/hotkeys";

import { CHORDS } from "./menu-keys";
import type { ChordActions } from "./menu-keys";

/** Classes for the large artwork at the top of a preview. */
export const previewArt = "size-37 rounded-md shadow-art-preview";

export interface PreviewProps {
  readonly onClose: () => void;
  readonly onBack: () => void;
  readonly registerActions: (actions: ChordActions | null) => void;
}

const useRegisterActions = (
  registerActions: PreviewProps["registerActions"],
  actions: ChordActions,
): void => {
  useLayoutEffect(() => {
    registerActions(actions);
  });

  useLayoutEffect(() => () => registerActions(null), [registerActions]);
};

export function PreviewActions({
  actions,
  registerActions,
}: {
  readonly actions: ChordActions;
  readonly registerActions: PreviewProps["registerActions"];
}) {
  useRegisterActions(registerActions, actions);

  return (
    <div className="flex flex-wrap gap-2">
      {CHORDS.map((chord) => {
        const action = actions[chord];

        if (action === undefined) return null;

        const main = chord === "command-menu.enter";

        return (
          <Button
            key={chord}
            variant={main ? "solid" : "secondary"}
            size="sm"
            className={cn(action.icon !== undefined && "pl-3", "md:pr-2")}
            disabled={action.disabled === true}
            pending={action.pending === true}
            onClick={action.run}
          >
            {action.icon}
            {action.label}
            <Keys
              aria-hidden
              hotkey={HOTKEYS[chord].defaultHotkey}
              tone={main ? "inverse" : "default"}
              className="max-md:hidden"
            />
          </Button>
        );
      })}
    </div>
  );
}

export function PreviewFrame({
  children,
  onBack,
}: {
  readonly children: ReactNode;
  readonly onBack: () => void;
}) {
  return (
    <div className="flex w-full flex-col gap-4 p-6">
      <button
        type="button"
        onClick={onBack}
        className="flex w-fit items-center gap-1.5 font-sans text-sm/xs font-medium text-text-muted md:hidden"
      >
        <ArrowLeftIcon className="size-4" />
        Back
      </button>
      {children}
    </div>
  );
}

/** A preview's heading and the line of detail under it. */
export function PreviewTitle({ title, meta }: { readonly title: string; readonly meta: string }) {
  return (
    <div className="flex flex-col gap-1">
      <h2 className="font-sans text-xl/xl font-heavy tracking-tight text-text">{title}</h2>
      <span className="font-sans text-base/sm text-text-muted">{meta}</span>
    </div>
  );
}
