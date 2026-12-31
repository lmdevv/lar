import { describeFailure, isFailure } from "@lar-media/mobile-core/failure";

const MIN_PASSWORD_LENGTH = 8;

const MAX_PASSWORD_LENGTH = 256;

/**
 * Why a new password can't be used, or null when it can. The core counts a password's code points
 * in its NFKC form, 8 to 256 of them (ADR 0006).
 */
export const passwordProblem = (password: string): string | null => {
  const length = Array.from(password.normalize("NFKC")).length;

  if (length < MIN_PASSWORD_LENGTH) return `Use at least ${MIN_PASSWORD_LENGTH} characters.`;

  return length > MAX_PASSWORD_LENGTH ? `Use at most ${MAX_PASSWORD_LENGTH} characters.` : null;
};

/** The line for an account form the core refused. */
export const accountFailureLine = (cause: unknown): string =>
  isFailure(cause, "Conflict") ? "That username is taken. Pick another." : describeFailure(cause);

/** The line for a password sign-in that failed. */
export const signInFailureLine = (cause: unknown): string => {
  if (isFailure(cause, "Unauthenticated")) return "Username or password isn’t correct.";

  if (isFailure(cause, "RateLimited")) return "Too many attempts. Wait a minute and try again.";

  return describeFailure(cause);
};
