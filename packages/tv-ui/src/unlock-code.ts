/** Minimum length of a shared-device unlock code per ADR 0006. */
export const UNLOCK_CODE_MIN_LENGTH = 4;

/** Maximum length of a shared-device unlock code per ADR 0006. */
export const UNLOCK_CODE_MAX_LENGTH = 7;

/** Appends a single numeric digit to an unlock code buffer up to `UNLOCK_CODE_MAX_LENGTH`. */
export const appendCodeDigit = (code: string, digit: string): string => {
  if (code.length >= UNLOCK_CODE_MAX_LENGTH || !/^\d$/u.test(digit)) return code;

  return `${code}${digit}`;
};

/** Removes the last digit from an unlock code buffer. */
export const backspaceCodeDigit = (code: string): string =>
  code.length === 0 ? "" : code.slice(0, -1);

/** Whether `code` has a valid ADR 0006 unlock code length (4 to 7 digits). */
export const isValidUnlockCode = (code: string): boolean =>
  code.length >= UNLOCK_CODE_MIN_LENGTH && code.length <= UNLOCK_CODE_MAX_LENGTH;
