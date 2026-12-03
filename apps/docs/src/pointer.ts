/**
 * Whether a click came from a pointer. A click made with the keyboard, by Enter or Space on the
 * focused control, carries no click count.
 */
export const isPointerClick = (event: MouseEvent): boolean => event.detail > 0;
