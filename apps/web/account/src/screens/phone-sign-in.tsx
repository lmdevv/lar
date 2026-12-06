import { Button } from "@lar-media/ui/components/button";
import { QrCode } from "@lar-media/ui/components/qr-code";
import { Skeleton } from "@lar-media/ui/components/skeleton";
import { FieldError } from "@lar-media/ui/components/text-field";
import { useNow } from "@lar-media/ui/lib/use-now";
import { Link } from "@tanstack/react-router";
import { Match, Predicate } from "effect";
import { useEffect, useEffectEvent, useState } from "react";

import { AuthPage, Lede, PageTitle } from "@/components/auth-page";
import { SharedDeviceError, useAccountActions } from "@/session/account";
import type { PhoneCode } from "@/session/account";

import { failureLine } from "./entry/submission";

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

/**
 * `Expires in 9:41`, counting down to `Expires in 0:00`. It rounds down, so a fresh ten-minute code
 * reads `10:00` though `now` last ticked before the code arrived.
 */
export const expiresIn = (expiresAt: number, now: number): string => {
  const seconds = Math.max(0, Math.floor((expiresAt - now) / 1000));

  return `Expires in ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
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
          <PageTitle>Sign in with your phone.</PageTitle>
          <Skeleton aria-label="Getting a code" className="size-48 rounded-control" />
        </>
      ),
      waiting: ({ code }) => <Waiting code={code} origin={origin} now={now} />,
      refused: ({ why }) => (
        <div className="flex flex-col gap-3">
          <PageTitle>{why === "denied" ? "Sign-in denied." : "The code expired."}</PageTitle>
          <Lede>Get a new code to try again.</Lede>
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

  return (
    <>
      <div className="flex flex-col gap-3">
        <PageTitle>Sign in with your phone.</PageTitle>
        <Lede>Scan this with a phone that's signed in, then approve.</Lede>
      </div>
      <QrCode
        value={link}
        label="Code to scan with your phone"
        className="size-48 rounded-control p-1.5"
      />
      <div className="flex flex-col gap-1">
        <p className="font-mono text-heading/heading font-semibold tracking-caps text-text">
          {code.userCode}
        </p>
        <p className="font-mono text-caption/caption text-text-muted">
          {`${expiresIn(code.expiresAt, now)} · ${link.replace(/^https?:\/\//u, "").replace(/\?.*$/u, "")}`}
        </p>
      </div>
    </>
  );
}
