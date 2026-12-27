import { usePlatform } from "@lar-media/sdk/react";
import type { PlatformSdk } from "@lar-media/sdk/promise";
import { createContext, use, useEffect, useState, useSyncExternalStore } from "react";
import type { ReactNode } from "react";

import { MEDIA_BASE_URL } from "@/env";
import { useLastSession } from "@/session/session";

import { DropArea } from "./drop-area";
import { openHasher } from "./hasher";
import type { Hasher } from "./hasher";
import { pickDropped } from "./pick";
import { senderFor } from "./sender";
import { troubleOf } from "./trouble";
import { UploadStatus } from "./upload-status";
import { openUploads } from "./uploads";
import type { Uploads } from "./uploads";

/** How long after it opened the page loads what hashes files, to ask for its first pictures first. */
const LOAD_AFTER_MS = 5000;

const UploadsContext = createContext<Uploads | null>(null);

/** The page's uploads; null for someone who may not upload. */
export const useUploads = (): Uploads | null => use(UploadsContext);

/** The uploads of one session. */
interface Opened {
  /** The person and the session, as `userId|sessionId`. */
  readonly subject: string;
  readonly uploads: Uploads;
  readonly hasher: Hasher;
}

const openFor = (subject: string, { session }: PlatformSdk): Opened => {
  const hasher = openHasher();
  const send = senderFor({ url: MEDIA_BASE_URL, session, subject, network: window });

  return { subject, hasher, uploads: openUploads({ hash: hasher.hash, send, troubleOf }) };
};

/**
 * Keeps the uploads of the session for all the screens under it, takes files dropped anywhere on the
 * page, and shows how they go, also while the server is out of reach. Once the session is over or is
 * another one, what goes is stopped. A session without `photos:edit` gets the screens alone.
 */
export function UploadsProvider({ children }: { readonly children: ReactNode }) {
  const platform = usePlatform();
  const session = useLastSession();
  const [opened, setOpened] = useState<Opened | null>(null);

  const subject =
    session !== null && session.scopes.includes("photos:edit")
      ? `${session.userId}|${session.sessionId}`
      : null;

  if (subject !== (opened?.subject ?? null)) {
    setOpened(subject === null ? null : openFor(subject, platform));
  }

  return (
    <UploadsContext value={opened?.uploads ?? null}>
      {children}
      {opened === null ? null : <Uploading key={opened.subject} {...opened} />}
    </UploadsContext>
  );
}

const askToStay = (event: BeforeUnloadEvent): void => event.preventDefault();

function Uploading({ uploads, hasher }: Opened) {
  const progress = useSyncExternalStore(uploads.subscribe, uploads.getSnapshot);
  const isGoing = progress?.going === true;

  useEffect(() => {
    const loading = setTimeout(hasher.load, LOAD_AFTER_MS);

    return () => {
      clearTimeout(loading);
      uploads.stop();
      hasher.close();
    };
  }, [uploads, hasher]);

  useEffect(() => {
    if (!isGoing) return undefined;

    window.addEventListener("beforeunload", askToStay);

    return () => window.removeEventListener("beforeunload", askToStay);
  }, [isGoing]);

  return (
    <>
      <UploadStatus uploads={uploads} progress={progress} />
      <DropArea onDrop={(dropped) => uploads.add((signal) => pickDropped(dropped, signal))} />
    </>
  );
}
