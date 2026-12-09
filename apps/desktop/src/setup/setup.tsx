import { Button } from "@lar-media/ui/components/button";
import { AppCube } from "@lar-media/ui/components/cube";
import { TextField } from "@lar-media/ui/components/text-field";
import { useFocusPolicy } from "@lar-media/ui/lib/focus-policy";
import { describeConnectFailure } from "@lar-media/mobile-core/server";
import { RotateCwIcon, ServerIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";

import { BRANDS } from "../brands";
import type { FindServerFailure, ServerOrigin } from "../server-address";
import type { LarSetup } from "../setup-api";
import type { SetupPage } from "../setup-page";

function Heading({ children }: { readonly children: ReactNode }) {
  return (
    <h1 className="text-center text-title/title font-bold tracking-display text-text">
      {children}
    </h1>
  );
}

/** The address field: Enter or Connect looks for the server, and the window loads it once found. */
function Connect({
  name,
  server,
  setup,
}: {
  readonly name: string;
  readonly server: ServerOrigin | null;
  readonly setup: LarSetup;
}) {
  const field = useRef<HTMLInputElement>(null);
  const [failure, setFailure] = useState<FindServerFailure | null>(null);
  const [pending, setPending] = useState(false);

  const connect = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    setPending(true);

    const answer = await setup.connect(field.current?.value ?? "");

    if (answer.ok) return;

    setFailure(answer.failure);
    setPending(false);
  };

  useEffect(() => {
    if (!pending) field.current?.focus();
  }, [pending]);

  return (
    <>
      <Heading>{name}</Heading>
      <form
        onSubmit={(event) => void connect(event)}
        className="flex w-80 max-w-full flex-col gap-4"
      >
        <TextField
          ref={field}
          label="Server"
          placeholder="nas.tailnet.ts.net"
          defaultValue={server ?? ""}
          disabled={pending}
          error={failure === null ? undefined : describeConnectFailure(failure)}
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          inputMode="url"
        />
        <Button type="submit" disabled={pending}>
          Connect
        </Button>
      </form>
    </>
  );
}

/** The saved server didn't answer: Retry, which also runs when the system comes back online. */
function Unreachable({
  server,
  setup,
}: {
  readonly server: ServerOrigin;
  readonly setup: LarSetup;
}) {
  const [retrying, setRetrying] = useState(false);

  useEffect(() => {
    const retry = (): void => {
      setRetrying(true);
      void setup.retry();
    };

    window.addEventListener("online", retry);

    return () => {
      window.removeEventListener("online", retry);
    };
  }, [setup]);

  return (
    <>
      <Heading>Can&apos;t reach {new URL(server).host}</Heading>
      <div className="flex flex-wrap justify-center gap-3">
        <Button
          autoFocus
          disabled={retrying}
          onClick={() => {
            setRetrying(true);
            void setup.retry();
          }}
        >
          <RotateCwIcon aria-hidden />
          Retry
        </Button>
        <Button variant="ghost" onClick={() => void setup.changeServer()}>
          <ServerIcon aria-hidden />
          Change server
        </Button>
      </div>
    </>
  );
}

/** The app's first page, and the page it shows when its server can't be reached. */
export function Setup({ page, setup }: { readonly page: SetupPage; readonly setup: LarSetup }) {
  useFocusPolicy();

  return (
    <main className="flex min-h-svh flex-col items-center justify-center gap-8 bg-bg px-5 pb-16 font-sans text-text">
      <AppCube app={page.app} className="size-16" />
      {page.state.kind === "connect" ? (
        <Connect name={BRANDS[page.app].name} server={page.state.server} setup={setup} />
      ) : (
        <Unreachable server={page.state.server} setup={setup} />
      )}
    </main>
  );
}
