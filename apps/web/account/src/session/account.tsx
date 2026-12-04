import { createPlatform, holdGuestSignIn, holdSignIn, readDevice } from "@lar-media/sdk/promise";
import type {
  BrowserDevice,
  DeviceOrder,
  PlatformInvite,
  PlatformSdk,
} from "@lar-media/sdk/promise";
import { PlatformClientProvider, usePlatform } from "@lar-media/sdk/react";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { Match, Predicate } from "effect";
import { createContext, use, useMemo, useSyncExternalStore } from "react";
import type { ReactNode } from "react";

import type { BrowserStore } from "@lar-media/ui/lib/browser-session";
import { deviceName } from "./device-name";
import type { TileProof, UserId } from "./platform-types";

interface AccountContext {
  readonly store: BrowserStore;
  readonly url: string;
  readonly signInUrl: string;
  readonly device: BrowserDevice | null;
}

const Context = createContext<AccountContext | null>(null);

const useAccountContext = (): AccountContext => {
  const context = use(Context);

  if (context === null) throw new Error("useAccount must be used inside AccountProvider");

  return context;
};

/** The device this browser keeps, current across tabs; null before its first sign-in. */
export const useDevice = (): BrowserDevice | null => useAccountContext().device;

/** Provides the platform client on the browser's one session, which every tab follows. */
export function AccountProvider({
  store,
  platform,
  url,
  signInUrl,
  children,
}: {
  readonly store: BrowserStore;
  /** The page's client on `store`'s session, opened by the entry point. */
  readonly platform: PlatformSdk;
  readonly url: string;
  /** The media server's sign-in boundary, where every sign-in goes (ADR 0007). */
  readonly signInUrl: string;
  readonly children: ReactNode;
}) {
  const device = useSyncExternalStore(store.subscribe, store.device, store.device);

  const context = useMemo(
    () => ({ store, url, signInUrl, device }),
    [store, url, signInUrl, device],
  );

  return (
    <Context value={context}>
      <PlatformClientProvider platform={platform}>{children}</PlatformClientProvider>
    </Context>
  );
}

const returnsToStartAfterSignIn = (pathname: string): boolean =>
  pathname === "/" || pathname === "/invite" || pathname === "/reset";

/** The code a phone approves to sign this browser in, and when the server stops taking it. */
export interface PhoneCode {
  readonly userCode: string;
  readonly expiresAt: number;
}

/**
 * A password sign-in, a first owner, a join or sign-in invite, a reset link, or a device code that
 * a signed-in phone approves: `onCode` hears the code to show, and `signal` stops the wait.
 */
type SignIn =
  | { readonly kind: "password"; readonly username: string; readonly password: string }
  | { readonly kind: "setUpOwner"; readonly username: string; readonly password: string }
  | ({ readonly kind: "invite" } & PlatformInvite)
  | { readonly kind: "reset"; readonly code: string; readonly password: string }
  | {
      readonly kind: "phone";
      readonly signal: AbortSignal;
      readonly onCode: (code: PhoneCode) => void;
    };

/** The sign-in worked, but this browser is a shared device, which opens tiles instead. */
export class SharedDeviceError extends Error {
  constructor() {
    super("This browser is a shared device. Choose your tile instead.");
    this.name = "SharedDeviceError";
  }
}

/** The ways to change who this browser acts as. */
export interface AccountActions {
  /** Signs in, registers this browser as a device, and makes the person this browser's one. */
  readonly signIn: (signIn: SignIn) => Promise<void>;
  /** Redeems only against the confirmed session; a changed session stays signed in. */
  readonly signInAsGuest: (guest: {
    readonly code: string;
    readonly name: string;
    readonly replacing: string | null;
  }) => Promise<"opened" | "changed">;
  /** Opens a person's tile on this shared device, with a proof for a locked tile. */
  readonly openTile: (userId: UserId, proof?: TileProof) => Promise<void>;
  /** Signs this browser's person out; switching person is signing out, then in. */
  readonly signOut: () => Promise<void>;
}

const signInWith = (opener: PlatformSdk): ((signIn: SignIn) => Promise<void>) =>
  Match.type<SignIn>().pipe(
    Match.discriminatorsExhaustive("kind")({
      password: (password) => opener.session.signInWithPassword(password),
      setUpOwner: (owner) => opener.session.setUpOwner(owner),
      invite: (invite) => opener.session.acceptInvite(invite),
      reset: (reset) => opener.session.resetPassword(reset),
      phone: async ({ signal, onCode }) => {
        const pending = await opener.session.startDeviceSignIn(deviceName());

        signal.throwIfAborted();
        onCode({ userCode: pending.userCode, expiresAt: pending.expiresAt });
        await pending.complete({ signal });
      },
    }),
  );

/** The actions on this browser's session, for the current client. */
export const useAccountActions = (): AccountActions => {
  const { store, url, signInUrl } = useAccountContext();
  const platform = usePlatform();
  const navigate = useNavigate();
  const router = useRouter();

  const signInThenKeep = async (
    start: (opener: PlatformSdk, kept: BrowserDevice | null) => Promise<DeviceOrder>,
  ): Promise<void> => {
    const kept = await readDevice(store.sessions);
    const held = holdSignIn();
    const opener = createPlatform({ url, signInUrl, connection: "http", storage: held.storage });

    try {
      const order = await start(opener, kept);

      if (!(await held.keep(store.sessions, order))) {
        throw new Error("Someone else signed in here at the same moment.");
      }
    } catch (cause) {
      await opener.session.signOut().catch(() => undefined);

      throw cause;
    } finally {
      await opener.dispose();
    }
  };

  return {
    signIn: async (signIn) => {
      await signInThenKeep(async (opener, kept) => {
        await signInWith(opener)(signIn);

        const name = deviceName();

        const joined = await opener.core.devices.registry
          .enroll(kept === null ? { name } : { name, device: kept.code })
          .catch((cause: unknown) => {
            throw Predicate.isTagged(cause, "Conflict") ? new SharedDeviceError() : cause;
          });

        // A phone sign-in left after its approval keeps nothing; the session it opened ends.
        if (signIn.kind === "phone") signIn.signal.throwIfAborted();

        return {
          deviceId: joined.deviceId,
          code: joined.device,
          sequence: joined.joinSequence,
          basedOn: kept?.id ?? null,
        };
      });

      if (returnsToStartAfterSignIn(router.state.location.pathname)) {
        await navigate({ to: "/", replace: true });
      }
    },
    signInAsGuest: async ({ code, name, replacing }) => {
      const held = await holdGuestSignIn(store.sessions, replacing);

      if (held === null) return "changed";
      const opener = createPlatform({ url, signInUrl, connection: "http", storage: held.storage });

      try {
        await opener.session.signInAsGuest({ code, name });

        if (!(await held.keep())) {
          await opener.session.signOut().catch(() => undefined);

          return "changed";
        }

        return "opened";
      } catch (cause) {
        await opener.session.signOut().catch(() => undefined);
        throw cause;
      } finally {
        await opener.dispose();
      }
    },
    openTile: async (userId, proof) => {
      await signInThenKeep(async (opener, kept) => {
        if (kept === null) throw new SharedDeviceError();

        await opener.session.openTile(
          proof === undefined
            ? { device: kept.code, userId }
            : { device: kept.code, userId, proof },
        );

        const { device } = await opener.core.auth.sessions.current();

        if (device === null) throw new Error("The server's answer named no device. Try again.");

        return {
          deviceId: device.deviceId,
          code: kept.code,
          sequence: device.joinSequence,
          basedOn: kept.id,
        };
      });

      await navigate({ to: "/home" });
    },
    signOut: async () => {
      try {
        await platform.session.signOut();
      } finally {
        await navigate({ to: "/" });
      }
    },
  };
};
