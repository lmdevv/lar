import { Button } from "@lar-media/ui/components/button";
import { useReportAppError } from "@lar-media/ui/components/error-reporting";
import { useRouter } from "@tanstack/react-router";
import type { ErrorComponentProps } from "@tanstack/react-router";
import { useEffect } from "react";

import { AuthPage, Lede, PageTitle } from "@/components/auth-page";

/** The empty page canvas shown while the gate waits for the server or the session. */
export function BlankPage() {
  return <div aria-busy className="min-h-svh bg-page" />;
}

/** The server did not answer. */
export function UnreachableScreen({ retry }: { readonly retry: () => void }) {
  return (
    <AuthPage>
      <div className="flex flex-col gap-3">
        <PageTitle>Can't reach the server.</PageTitle>
        <Lede>Check the connection, then try again.</Lede>
      </div>
      <Button size="lg" className="w-full" onClick={retry}>
        Try again
      </Button>
    </AuthPage>
  );
}

/** A page that threw while it loaded or drew. Its error goes to the server's log. */
export function RouteErrorScreen({ error, reset }: ErrorComponentProps) {
  const router = useRouter();
  const report = useReportAppError();

  useEffect(() => report(error, "route"), [error, report]);

  return (
    <AuthPage>
      <PageTitle>Something went wrong.</PageTitle>
      <Button
        size="lg"
        className="w-full"
        onClick={() => {
          reset();
          void router.invalidate();
        }}
      >
        Try again
      </Button>
    </AuthPage>
  );
}
