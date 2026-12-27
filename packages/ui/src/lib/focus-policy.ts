import { useCallback, useEffect, useLayoutEffect, useState } from "react";
import type { Ref } from "react";

/**
 * The focus and shortcut rules every web app follows:
 *
 * 1. Shortcuts are global. They yield only to text fields, to open menus and dialogs, and to the
 *    keys a focused control uses itself (Space on a checkbox, arrows on a slider, Enter anywhere).
 * 2. A pointer click leaves nothing focused, except on text fields, sliders, and radio buttons.
 * 3. An overlay returns focus to its opener on close only when it was opened from the keyboard.
 *
 * Focus rings stay: `:focus-visible` shows them after keyboard use.
 */

/** How a person last pressed something: a key, or a mouse, finger, or pen. */
type InputModality = "keyboard" | "pointer";

/** What the focused element is, as far as the keys and clicks it keeps go. */
export type ControlKind = "none" | "text" | "slider" | "toggle" | "radio" | "control";

const ARROWS = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"];

/**
 * The keys each kind of focused control uses itself, which shortcuts leave to it. Enter activates
 * whatever control has focus; a text field takes every key.
 */
const KEYS_KEPT: Readonly<Record<ControlKind, ReadonlySet<string> | "every">> = {
  none: new Set(),
  text: "every",
  slider: new Set(["Enter", ...ARROWS, "Home", "End", "PageUp", "PageDown"]),
  toggle: new Set(["Enter", " "]),
  radio: new Set(["Enter", " ", ...ARROWS]),
  control: new Set(["Enter"]),
};

/** Input types that are buttons in all but name: a click on them is a press, not a place to type. */
const BUTTON_INPUT_TYPES = new Set(["button", "submit", "reset", "image", "file", "color"]);

const TOGGLE_ROLES = new Set(["checkbox", "switch", "menuitemcheckbox"]);

const RADIO_ROLES = new Set(["radio", "menuitemradio"]);

const TEXT_ROLES = new Set(["textbox", "searchbox"]);

/**
 * The attribute that marks an overlay that is part of the screen under it rather than a dialog:
 * Now Playing, or a player panel such as the tracks or episodes popover.
 */
const KEEPS_SHORTCUTS_ATTRIBUTE = "data-keeps-shortcuts";

/**
 * Spread on an overlay popup that is part of the screen under it, such as a full-screen view or a
 * player panel, so the screen's shortcuts keep working while it is open. Keys the overlay handles
 * itself stay its own, since a handled key press is not a shortcut.
 */
export const keepsShortcutsProps = { [KEEPS_SHORTCUTS_ATTRIBUTE]: "" } as const;

// No `listbox`: every listbox in the apps sits inside a dialog, which this already matches.
const OPEN_OVERLAY = `:is([role="dialog"], [role="alertdialog"], [role="menu"], dialog[open]):not([data-closed], [hidden], [${KEEPS_SHORTCUTS_ATTRIBUTE}])`;

/**
 * Whether a shortcut on `key` must let the key press through.
 *
 * @param focused - The kind of element with focus; `none` when it is the page itself.
 * @param overlayOpen - Whether a menu or dialog is open.
 */
export function shortcutYields(key: string, focused: ControlKind, overlayOpen: boolean): boolean {
  const kept = KEYS_KEPT[focused];

  return overlayOpen || kept === "every" || kept.has(key);
}

/** Whether a control keeps the focus a pointer click gives it: typing and arrow keys need it. */
export function keepsFocusOnClick(kind: ControlKind): boolean {
  return kind === "text" || kind === "slider" || kind === "radio";
}

const inputKind = (input: HTMLInputElement): ControlKind => {
  if (input.type === "range") return "slider";

  if (input.type === "checkbox") return "toggle";

  if (input.type === "radio") return "radio";

  return BUTTON_INPUT_TYPES.has(input.type) ? "control" : "text";
};

/** Read what kind of control an element is. The page itself (`body`) and non-elements are `none`. */
function controlKindOf(target: EventTarget | null): ControlKind {
  if (!(target instanceof HTMLElement) || target === target.ownerDocument.body) return "none";

  if (target instanceof HTMLInputElement) return inputKind(target);

  if (target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return "text";

  if (target.isContentEditable) return "text";

  const role = target.getAttribute("role") ?? "";

  if (role === "slider") return "slider";

  if (TOGGLE_ROLES.has(role)) return "toggle";

  if (RADIO_ROLES.has(role)) return "radio";

  return TEXT_ROLES.has(role) ? "text" : "control";
}

/** Whether the element is a place to type text, which keeps every key. */
export function isTypingTarget(target: EventTarget | null): boolean {
  return controlKindOf(target) === "text";
}

/** Whether a menu or dialog is open, other than a full-screen view marked {@link keepsShortcutsProps}. */
export function isOverlayOpen(): boolean {
  return document.querySelector(OPEN_OVERLAY) !== null;
}

/**
 * Whether a key press belongs to a text field, an open menu or dialog, or the focused control
 * rather than to a global shortcut. A shortcut handler that acts on the press prevents its default,
 * so Space on a focused button plays instead of pressing the button again.
 */
export function keyPressYields(event: KeyboardEvent): boolean {
  return shortcutYields(event.key, controlKindOf(event.target), isOverlayOpen());
}

/**
 * The registration options {@link unlessYielding} needs from a hotkey library such as TanStack
 * Hotkeys: the library neither skips nor prevents a key press, since the policy decides both.
 */
export const shortcutOptions = {
  ignoreInputs: false,
  preventDefault: false,
  stopPropagation: false,
} as const;

/**
 * Wrap a global shortcut's action in rule 1. The action skips a key press that something already
 * handled (`defaultPrevented`) or that {@link keyPressYields}; otherwise it prevents the default,
 * so Space on a focused button plays instead of pressing the button, and runs.
 */
export const unlessYielding =
  (run: (event: KeyboardEvent) => void) =>
  (event: KeyboardEvent): void => {
    if (event.defaultPrevented || keyPressYields(event)) return;

    event.preventDefault();
    run(event);
  };

let lastModality: InputModality = "pointer";

const markKeyboard = (): void => {
  lastModality = "keyboard";
};

const markPointer = (): void => {
  lastModality = "pointer";
};

/**
 * What a click presses: the nearest of these around its target. Dialog, menu, and listbox popups
 * and other focusable containers are not on the list, so a click on plain content inside one keeps
 * focus where it is.
 */
const PRESSABLE = `:is(button, a[href], input, select, textarea, [role="button"], [role="link"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="tab"], [role="option"], [role="checkbox"], [role="switch"], [role="radio"], [role="slider"])`;

/**
 * After a pointer click on a button or link, take focus off it so later keys go to shortcuts.
 * Heard as the first thing on the window, so a handler that stops the click cannot hide it, and
 * checked once the click's handlers have run, so focus a handler moved elsewhere stays there.
 */
const blurAfterPointerClick = (event: MouseEvent): void => {
  if (event.detail === 0 || !(event.target instanceof Element)) return;

  const pressed = event.target.closest(PRESSABLE);

  if (!(pressed instanceof HTMLElement) || keepsFocusOnClick(controlKindOf(pressed))) return;

  setTimeout(() => {
    if (pressed === pressed.ownerDocument.activeElement) pressed.blur();
  }, 0);
};

/**
 * Install rule 2 and the input tracking rule 3 reads: a pointer click leaves nothing focused, and
 * every key and pointer press is recorded for {@link useKeyboardFocusReturn}. Call it once, from
 * the app's root component.
 *
 * It listens from a layout effect, which React runs before all the plain effects of the same render.
 * So whenever a component mounts whose effect listens on the window too, and may stop an event, this
 * hears the event first.
 */
export function useFocusPolicy(): void {
  useLayoutEffect(() => {
    window.addEventListener("keydown", markKeyboard, true);
    window.addEventListener("pointerdown", markPointer, true);
    window.addEventListener("click", blurAfterPointerClick, true);

    return () => {
      window.removeEventListener("keydown", markKeyboard, true);
      window.removeEventListener("pointerdown", markPointer, true);
      window.removeEventListener("click", blurAfterPointerClick, true);
    };
  }, []);
}

const assignRef = <T>(ref: Ref<T> | undefined, value: T | null): void => {
  if (ref === null || ref === undefined) return;

  if ("current" in ref) ref.current = value;
  else ref(value);
};

/** The attribute Base UI sets on a popup each time it opens, a reopen mid-close included. */
const OPEN_ATTRIBUTE = "data-open";

/**
 * Rule 3 for an overlay popup: spread the result on the popup. It records how the overlay opened
 * on every open, including a reopen during its closing animation, which keeps the same popup
 * element. After a keyboard open, `finalFocus` is `afterKeyboard`, which by default gives the
 * opener focus back. After a mouse, touch, or pen open it is `false`, so focus goes nowhere,
 * however the overlay closes.
 *
 * @param forwarded - A ref the popup's caller passed, kept working alongside the hook's own.
 * @param afterKeyboard - Where focus goes on close after a keyboard open, as the popup's
 *   `finalFocus` takes it.
 */
export function useKeyboardFocusReturn<T extends HTMLElement, F = true>(
  forwarded?: Ref<T>,
  afterKeyboard?: F,
) {
  const [openedByKeyboard, setOpenedByKeyboard] = useState(false);
  const [popup, setPopup] = useState<T | null>(null);

  const ref = useCallback(
    (element: T | null) => {
      setPopup(element);
      assignRef(forwarded, element);
    },
    [forwarded],
  );

  useEffect(() => {
    if (popup === null) return undefined;

    const recordOpen = (): void => {
      if (popup.hasAttribute(OPEN_ATTRIBUTE)) setOpenedByKeyboard(lastModality === "keyboard");
    };

    recordOpen();

    const observer = new MutationObserver(recordOpen);

    observer.observe(popup, { attributeFilter: [OPEN_ATTRIBUTE] });

    return () => observer.disconnect();
  }, [popup]);

  return { ref, finalFocus: openedByKeyboard ? (afterKeyboard ?? true) : false };
}
