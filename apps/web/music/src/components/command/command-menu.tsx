import { usePlayer } from "@lar-media/player/react";
import { useHotkey, useHotkeys } from "@tanstack/react-hotkeys";
import { SearchIcon, XIcon } from "lucide-react";
import { useCallback, useDeferredValue, useEffect, useRef, useState } from "react";
import type { PointerEvent } from "react";
import { toast } from "sonner";

import { useUi } from "@/components/shell/ui-state";
import { Dialog, DialogBackdrop, DialogPopup, DialogPortal } from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip } from "@/components/ui/tooltip";
import { HOTKEYS } from "@/lib/hotkeys";
import { useMe } from "@/lib/platform";

import { ActionBar, useItemActions } from "./item-actions";
import { ItemRow } from "./item-row";
import { inlineDetailOf } from "./items";
import { CHORDS, chordEntries, runnableAction } from "./menu-keys";
import type { Chord } from "./menu-keys";
import { useCommandRadio, useMenuItems } from "./use-menu-items";
import type { CommandRadioState } from "./use-menu-items";

const HOVER_INTENT_MS = 155;

/**
 * The ⌘K command menu: compact unified search across your library, accessible stations, allowed
 * directory hits, now playing, and commands, with a media-only Action bar footer.
 */
export function CommandMenu() {
  const { commandOpen, setCommandOpen } = useUi();
  const [shortcutsOpen, setShortcutsOpen] = useState(false);

  const close = useCallback(() => {
    setShortcutsOpen(false);
    setCommandOpen(false);
  }, [setCommandOpen]);

  return (
    <Dialog
      open={commandOpen}
      onOpenChange={(open, details) => {
        if (!open && details.reason === "escape-key" && shortcutsOpen) {
          details.cancel();
          setShortcutsOpen(false);

          return;
        }

        if (!open) setShortcutsOpen(false);

        setCommandOpen(open);
      }}
    >
      <DialogPortal>
        <DialogBackdrop />
        <DialogPopup
          aria-label="Command menu"
          className="fixed inset-x-2 top-2 z-50 flex max-h-dvh-inset-sm flex-col overflow-hidden rounded-2xl border border-border bg-surface-raised text-text shadow-command outline-none data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 md:inset-x-auto md:top-[min(12vh,110px)] md:max-h-[calc(88dvh-1rem)] md:left-1/2 md:w-128.5 md:-translate-x-1/2"
        >
          {commandOpen ? (
            <MenuHost
              onClose={close}
              shortcutsOpen={shortcutsOpen}
              setShortcutsOpen={setShortcutsOpen}
            />
          ) : null}
        </DialogPopup>
      </DialogPortal>
    </Dialog>
  );
}

interface MenuHostProps {
  readonly onClose: () => void;
  readonly shortcutsOpen: boolean;
  readonly setShortcutsOpen: (open: boolean) => void;
}

interface MenuProps extends MenuHostProps {
  readonly query: string;
  readonly deferred: string;
  readonly setQuery: (value: string) => void;
}

function MenuHost(props: MenuHostProps) {
  const me = useMe();
  const [query, setQuery] = useState("");
  const deferred = useDeferredValue(query.trim());
  const menu = { ...props, query, deferred, setQuery };

  return me && me.role !== "guest" ? <RadioMenu {...menu} /> : <Menu {...menu} radio={null} />;
}

function RadioMenu(props: MenuProps) {
  const radio = useCommandRadio(props.deferred);
  const { error } = radio.library;
  useEffect(() => {
    if (error !== null) toast.error(error);
  }, [error]);

  return <Menu {...props} radio={radio} />;
}

function Menu({
  query,
  deferred,
  setQuery,
  radio,
  onClose,
  shortcutsOpen,
  setShortcutsOpen,
}: MenuProps & { readonly radio: CommandRadioState | null }) {
  const player = usePlayer();
  const { items, searching, directorySearching } = useMenuItems(deferred, onClose, radio);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [shortcutIndex, setShortcutIndex] = useState(0);
  const panel = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const footerRef = useRef<HTMLDivElement>(null);

  const hoverTimer = useRef<number | undefined>(undefined);

  const clearHoverIntent = useCallback(() => {
    if (hoverTimer.current !== undefined) {
      window.clearTimeout(hoverTimer.current);
      hoverTimer.current = undefined;
    }
  }, []);

  useEffect(() => {
    input.current?.focus();

    return () => clearHoverIntent();
  }, [clearHoverIntent]);

  const playing = radio?.broadcast?.canPause ?? player.status === "playing";
  const actionsFor = useItemActions(onClose, radio);
  const [selectionQuery, setSelectionQuery] = useState(deferred);

  if (selectionQuery !== deferred) {
    setSelectionQuery(deferred);
    setActiveId(null);
    setShortcutIndex(0);
  }

  const [first] = items;

  if (selectionQuery === deferred && activeId === null && !searching && first !== undefined) {
    setActiveId(first.id);
  }

  const active = Math.max(
    0,
    items.findIndex((item) => item.id === activeId),
  );

  const current = items[active];
  const hasFooter = current !== undefined && current.kind !== "action";
  const actions = current ? actionsFor(current) : {};
  const entries = chordEntries(actions);

  useEffect(() => {
    if (!hasFooter) setShortcutsOpen(false);
  }, [hasFooter, setShortcutsOpen]);

  const select = useCallback(
    (index: number) => {
      clearHoverIntent();
      setShortcutIndex(0);
      setActiveId(items[index]?.id ?? null);
    },
    [clearHoverIntent, items],
  );

  useEffect(() => {
    list.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const run = (chord: Chord) => {
    const key =
      shortcutsOpen && chord === "command-menu.enter" ? entries[shortcutIndex]?.chord : chord;

    setShortcutsOpen(false);

    if (key) runnableAction(actions, key)?.run();
  };

  const onRowPointerMove = useCallback(
    (index: number, event: PointerEvent<HTMLDivElement>) => {
      if (event.pointerType === "touch") return;

      clearHoverIntent();

      if (shortcutsOpen) return;

      const focused = document.activeElement;

      if (focused !== null && footerRef.current?.contains(focused) === true) return;

      if (index === active) return;

      hoverTimer.current = window.setTimeout(() => {
        hoverTimer.current = undefined;
        setShortcutIndex(0);
        setActiveId(items[index]?.id ?? null);
      }, HOVER_INTENT_MS);
    },
    [active, clearHoverIntent, items, shortcutsOpen],
  );

  const onRowSelect = (index: number) => {
    const item = items[index];

    if (!item) return;
    setShortcutsOpen(false);
    select(index);
    runnableAction(actionsFor(item), "command-menu.enter")?.run();
  };

  const move = (direction: 1 | -1) => {
    clearHoverIntent();

    if (shortcutsOpen) {
      const count = entries.length;

      if (count > 0) setShortcutIndex((index) => (index + direction + count) % count);

      return;
    }

    if (items.length === 0) return;

    select(Math.min(Math.max(active + direction, 0), items.length - 1));
  };

  useHotkeys(
    [
      { hotkey: "ArrowDown", callback: () => move(1) },
      { hotkey: "Control+J", callback: () => move(1) },
      { hotkey: "ArrowUp", callback: () => move(-1) },
      { hotkey: "Control+P", callback: () => move(-1) },
      ...CHORDS.map((chord) => ({
        hotkey: HOTKEYS[chord],
        callback: () => run(chord),
        options: { enabled: query.trim() === deferred },
      })),
    ],
    // Listen on the input directly so Base UI's DialogPopup onKeyDown does not swallow arrow keys.
    { target: input, capture: true },
  );

  const onShortcutsOpenChange = (open: boolean) => {
    if (open) {
      input.current?.focus();
      setShortcutIndex(0);
    }

    setShortcutsOpen(open);
  };

  useHotkey(
    HOTKEYS["command-menu.shortcuts"],
    (event) => {
      if (!event.repeat) onShortcutsOpenChange(!shortcutsOpen);
    },
    { ignoreInputs: false, enabled: hasFooter },
  );

  useHotkey("Tab", () => setShortcutsOpen(false), {
    target: panel,
    ignoreInputs: false,
    preventDefault: false,
    stopPropagation: false,
    enabled: shortcutsOpen,
  });

  const showSpinner = searching || (items.length === 0 && directorySearching);
  const empty = items.length === 0 && !searching && !directorySearching;

  return (
    <div ref={panel} className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-15 shrink-0 items-center gap-3 border-b border-border px-4.5">
        {showSpinner ? (
          <Spinner className="size-5 shrink-0 text-text-muted" label="Searching" />
        ) : (
          <SearchIcon aria-hidden className="size-5 shrink-0 text-text-muted" />
        )}
        <input
          ref={input}
          autoComplete="off"
          spellCheck={false}
          aria-label={radio !== null ? "Search music and stations" : "Search your library"}
          aria-activedescendant={current === undefined ? undefined : `command-${current.id}`}
          aria-controls="command-list"
          role="combobox"
          aria-expanded
          placeholder={radio !== null ? "Search music and stations…" : "Search your library…"}
          value={query}
          onChange={(event) => {
            setShortcutsOpen(false);
            clearHoverIntent();
            setQuery(event.target.value);
          }}
          className="h-full min-w-0 grow bg-transparent font-sans text-lg/md text-text outline-none placeholder:text-text-muted"
        />
        <Tooltip label="Close" shortcut="Escape" disabled={shortcutsOpen}>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="flex size-7 shrink-0 items-center justify-center rounded-sm text-text-muted transition-colors outline-none hover:bg-text/10 hover:text-text focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            <XIcon aria-hidden className="size-4.5" />
          </button>
        </Tooltip>
      </div>

      {empty ? (
        <div className="flex flex-col items-center justify-center gap-2.5 px-4 py-10 text-center">
          <SearchIcon aria-hidden className="size-6 text-text-muted" />
          <span className="font-sans text-base/sm font-medium text-text">
            Nothing matches “{deferred}”
          </span>
        </div>
      ) : items.length === 0 ? (
        <div className="flex items-center justify-center gap-2.5 px-4 py-10 text-text-muted">
          <Spinner className="size-4 text-text-muted" label="Searching" />
          <span className="font-sans text-base/sm">Searching…</span>
        </div>
      ) : (
        <div
          ref={list}
          id="command-list"
          role="listbox"
          tabIndex={-1}
          aria-label="Results and commands"
          onPointerLeave={clearHoverIntent}
          className="flex min-h-0 flex-1 flex-col gap-px overflow-y-auto overscroll-contain p-1.5 md:max-h-95.5 md:flex-initial"
        >
          {items.map((item, index) => {
            const previous = items[index - 1];

            const divider =
              previous !== undefined &&
              ((item.kind === "action") !== (previous.kind === "action") ||
                (deferred === "" &&
                  previous.section === "Now playing" &&
                  item.section !== "Now playing"));

            return (
              <ItemRow
                key={item.id}
                item={item}
                index={index}
                active={index === active}
                detail={inlineDetailOf(item, items)}
                divider={divider}
                liveState={item.section === "Now playing" ? (playing ? "playing" : "paused") : null}
                onPointerMove={onRowPointerMove}
                onSelect={onRowSelect}
              />
            );
          })}
        </div>
      )}

      {hasFooter ? (
        <ActionBar
          actions={actions}
          shortcutsOpen={shortcutsOpen}
          onShortcutsOpenChange={onShortcutsOpenChange}
          shortcutIndex={shortcutIndex}
          footerRef={footerRef}
        />
      ) : null}
    </div>
  );
}
