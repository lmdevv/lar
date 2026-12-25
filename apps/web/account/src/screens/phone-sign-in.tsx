import { Button } from "@lar-media/ui/components/button";
import { QrCode } from "@lar-media/ui/components/qr-code";
import { Skeleton } from "@lar-media/ui/components/skeleton";
import { FieldError } from "@lar-media/ui/components/text-field";
import { copyText } from "@lar-media/ui/lib/secure-context";
import { useNow } from "@lar-media/ui/lib/use-now";
import { cn } from "@lar-media/ui/lib/utils";
import { Link } from "@tanstack/react-router";
import { Match, Predicate } from "effect";
import { CheckIcon, CopyIcon } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { toast } from "sonner";

import { AuthPage, Lede, PageTitle } from "@/components/auth-page";
import { SharedDeviceError, useAccountActions } from "@/session/account";
import type { PhoneCode } from "@/session/account";

import { failureLine } from "./entry/submission";

const COPIED_MS = 2000;

type CopyState = "idle" | "copied";

/** Each step of signing this browser in with a phone that approves its code. */
export type PhoneStep =
  | { readonly kind: "starting" }
  | { readonly kind: "waiting"; readonly code: PhoneCode }
  /** The phone denied the code, or nobody approved it in time. */
  | { readonly kind: "refused"; readonly why: "denied" | "expired" }
  | { readonly kind: "failed"; readonly message: string }
  /** A phone approved it, but this browser is a shared device, whose picker opens tiles instead. */
  | { readonly kind: "sharedDevice" };

/** The step a failed phone sign-in ends on. */
export const failedStep = (cause: unknown): PhoneStep => {
  if (cause instanceof SharedDeviceError) return { kind: "sharedDevice" };

  if (Predicate.isTagged(cause, "DeviceSignInRefused")) {
    const denied = Predicate.hasProperty(cause, "state") && cause.state === "denied";

    return { kind: "refused", why: denied ? "denied" : "expired" };
  }

  return { kind: "failed", message: failureLine(cause, {}) };
};

/** The page where a phone approves `userCode`, which the movies app and `/device` both read. */
export const approvalLink = (origin: string, userCode: string): string =>
  `${origin}/device?code=${encodeURIComponent(userCode)}`;

/** The address without a scheme where someone can enter a sign-in code manually. */
export const approvalAddress = (origin: string): string =>
  `${origin.replace(/^https?:\/\//u, "")}/device`;

/**
 * `Expires in 9:41`, counting down to `Expires in 0:00`. It rounds down, so a fresh ten-minute code
 * reads `10:00` though `now` last ticked before the code arrived.
 */
export const expiresIn = (expiresAt: number, now: number): string => {
  const seconds = Math.max(0, Math.floor((expiresAt - now) / 1000));

  return `Expires in ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};

/** Copies text to the clipboard and briefly confirms success, clearing its timer on unmount. */
const useCopyFeedback = () => {
  const [state, setState] = useState<CopyState>("idle");
  const timer = useRef<number | null>(null);
  const active = useRef(true);

  useEffect(() => {
    active.current = true;

    return () => {
      active.current = false;

      if (timer.current !== null) window.clearTimeout(timer.current);
    };
  }, []);

  const copy = async (value: string): Promise<void> => {
    try {
      await copyText(value);

      if (!active.current) return;

      if (timer.current !== null) window.clearTimeout(timer.current);
      setState("copied");
      timer.current = window.setTimeout(() => {
        timer.current = null;
        setState("idle");
      }, COPIED_MS);
    } catch {
      if (active.current) toast.error("Couldn't copy to the clipboard.");
    }
  };

  return { state, copy };
};

/** Starts a phone sign-in on mount and follows it; leaving the page stops it. */
const usePhoneSignIn = (): PhoneStep => {
  const { signIn } = useAccountActions();
  const [step, setStep] = useState<PhoneStep>({ kind: "starting" });

  const start = useEffectEvent((signal: AbortSignal) =>
    signIn({ kind: "phone", signal, onCode: (code) => setStep({ kind: "waiting", code }) }),
  );

  useEffect(() => {
    const stop = new AbortController();

    start(stop.signal).catch((cause: unknown) => {
      if (!stop.signal.aborted) setStep(failedStep(cause));
    });

    return () => stop.abort();
  }, []);

  return step;
};

/** Signing in with a phone; each new code mounts afresh, which starts a new sign-in. */
export function PhoneSignIn({ onPassword }: { readonly onPassword: () => void }) {
  const [round, setRound] = useState(0);

  return (
    <PhoneRound
      key={round}
      onAgain={() => setRound((current) => current + 1)}
      onPassword={onPassword}
    />
  );
}

function PhoneRound({
  onAgain,
  onPassword,
}: {
  readonly onAgain: () => void;
  readonly onPassword: () => void;
}) {
  const step = usePhoneSignIn();
  const now = useNow(1000);

  return (
    <PhoneSignInView
      step={step}
      origin={location.origin}
      now={now}
      onAgain={onAgain}
      onPassword={onPassword}
    />
  );
}

/** The phone sign-in page for `step`, without the sign-in it follows. */
export function PhoneSignInView({
  step,
  origin,
  now,
  onAgain,
  onPassword,
}: {
  readonly step: PhoneStep;
  readonly origin: string;
  readonly now: number;
  readonly onAgain: () => void;
  readonly onPassword: () => void;
}) {
  return (
    <AuthPage>
      <StepBody step={step} origin={origin} now={now} />
      <div className="flex flex-col gap-3">
        {step.kind === "refused" || step.kind === "failed" ? (
          <Button size="lg" className="w-full" onClick={onAgain}>
            Get a new code
          </Button>
        ) : null}
        <Button variant="subtle" size="lg" className="w-full" onClick={onPassword}>
          Use a password instead
        </Button>
      </div>
    </AuthPage>
  );
}

/** What the page says on each step, above its buttons. */
function StepBody({
  step,
  origin,
  now,
}: {
  readonly step: PhoneStep;
  readonly origin: string;
  readonly now: number;
}) {
  return Match.value(step).pipe(
    Match.discriminatorsExhaustive("kind")({
      starting: () => (
        <>
          <PageTitle className="text-center">Sign in with your phone.</PageTitle>
          <div className="flex flex-col items-center gap-4.5">
            <Skeleton aria-label="Getting a code" className="size-48 rounded-control" />
            <Skeleton className="h-14 w-full rounded-control" />
            <Skeleton className="h-4 w-28 rounded-bar" />
          </div>
          <section aria-label="Manual approval" className="flex flex-col items-center gap-3">
            <div className="flex w-full items-center gap-3" aria-hidden>
              <span className="h-px flex-1 bg-hairline" />
              <span className="text-micro/caption font-semibold tracking-eyebrow text-text-muted uppercase">
                Or open on a signed-in device
              </span>
              <span className="h-px flex-1 bg-hairline" />
            </div>
            <div className="flex h-9 items-center">
              <span className="truncate font-mono text-label/label text-text-muted">
                {approvalAddress(origin)}
              </span>
            </div>
          </section>
        </>
      ),
      waiting: ({ code }) => <Waiting code={code} origin={origin} now={now} />,
      refused: ({ why }) => (
        <div className="flex flex-col gap-3">
          <PageTitle>{why === "denied" ? "Sign-in denied." : "The code expired."}</PageTitle>
        </div>
      ),
      failed: ({ message }) => (
        <div className="flex flex-col gap-3">
          <PageTitle>Can't get a code.</PageTitle>
          <FieldError>{message}</FieldError>
        </div>
      ),
      sharedDevice: () => (
        <div className="flex flex-col gap-3">
          <PageTitle>This browser is a shared device.</PageTitle>
          <Lede>
            Open your tile from its picker instead.{" "}
            <Link to="/" className="font-semibold text-text underline underline-offset-2">
              Go to the picker
            </Link>
          </Lede>
        </div>
      ),
    }),
  );
}

function Waiting({
  code,
  origin,
  now,
}: {
  readonly code: PhoneCode;
  readonly origin: string;
  readonly now: number;
}) {
  const link = approvalLink(origin, code.userCode);
  const codeCopy = useCopyFeedback();
  const linkCopy = useCopyFeedback();
  const codeCopied = codeCopy.state === "copied";
  const linkCopied = linkCopy.state === "copied";

  return (
    <>
      <PageTitle className="text-center">Sign in with your phone.</PageTitle>
      <div className="flex flex-col items-center gap-4.5">
        <QrCode
          value={link}
          label="Code to scan with your phone"
          className="size-48 rounded-control p-2 ring-1 ring-hairline"
        />
        <button
          type="button"
          aria-label={codeCopied ? "Copied code" : `Copy code ${code.userCode}`}
          onClick={() => void codeCopy.copy(code.userCode)}
          className={cn(
            "group inline-flex h-14 w-full cursor-pointer items-center justify-center gap-3 rounded-control px-4 transition-colors",
            codeCopied
              ? "bg-success/12 text-success"
              : "bg-surface-raised text-text hover:bg-text/10",
          )}
        >
          <span className="font-mono text-logo/heading font-semibold tracking-caps">
            {code.userCode}
          </span>
          <span
            className={cn(
              "inline-flex shrink-0 items-center gap-1.5 text-label/label font-semibold transition-colors",
              codeCopied ? "text-success" : "text-text-muted group-hover:text-text",
            )}
          >
            {codeCopied ? (
              <>
                <CheckIcon className="size-4" strokeWidth={2} aria-hidden />
                Copied
              </>
            ) : (
              <CopyIcon className="size-4" strokeWidth={2} aria-hidden />
            )}
          </span>
        </button>
        <p className="font-mono text-caption/caption tabular-nums text-text-muted">
          {expiresIn(code.expiresAt, now)}
        </p>
      </div>
      <section aria-label="Manual approval" className="flex flex-col items-center gap-3">
        <div className="flex w-full items-center gap-3" aria-hidden>
          <span className="h-px flex-1 bg-hairline" />
          <span className="text-micro/caption font-semibold tracking-eyebrow text-text-muted uppercase">
            Or open on a signed-in device
          </span>
          <span className="h-px flex-1 bg-hairline" />
        </div>
        <button
          type="button"
          aria-label={linkCopied ? "Copied approval link" : "Copy approval link"}
          onClick={() => void linkCopy.copy(link)}
          className="group inline-flex max-w-full cursor-pointer items-center justify-center gap-2 rounded-control px-3.5 py-2.5 transition-colors hover:bg-text/10"
        >
          <span
            className={cn(
              "truncate font-mono text-label/label transition-colors",
              linkCopied ? "text-success" : "text-text-muted group-hover:text-text",
            )}
          >
            {approvalAddress(origin)}
          </span>
          <span
            className={cn(
              "inline-flex shrink-0 items-center gap-1 font-sans text-caption/caption font-semibold transition-colors",
              linkCopied ? "text-success" : "text-text-muted group-hover:text-text",
            )}
          >
            {linkCopied ? (
              <>
                <CheckIcon className="size-3.5" strokeWidth={2} aria-hidden />
                Copied
              </>
            ) : (
              <CopyIcon className="size-3.5" strokeWidth={2} aria-hidden />
            )}
          </span>
        </button>
      </section>
    </>
  );
}
