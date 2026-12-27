import { roomText } from "@lar-media/contracts/size-text";
import { usePlatform, usePlatformQuery } from "@lar-media/sdk/react";
import { Button } from "@lar-media/ui/components/button";
import { TextField } from "@lar-media/ui/components/text-field";
import { describeFailure } from "@lar-media/ui/lib/failure";
import { useRef, useState } from "react";
import type { MouseEvent } from "react";

import type { UserId } from "@/session/platform-types";

import { useActions } from "./action";
import { Failed, Muted } from "./parts";
import type { PhotoRoom } from "./types";

const GB = 1e9;

/** A limit as its field shows it, in GB; empty for none. */
export const limitDraft = (bytes: number | null): string =>
  bytes === null ? "" : String(Number((bytes / GB).toFixed(9)));

/**
 * The bytes a person means by what they typed: null for nothing typed, which is no limit, and
 * undefined for what is no number of GB. Two decimals at most, so `1,000` is not taken for 1 GB.
 */
export const limitTyped = (typed: string): number | null | undefined => {
  const text = typed.trim();

  if (text === "") return null;

  if (!/^\d+(?:[.,]\d{1,2})?$/u.test(text)) return undefined;

  const bytes = Math.round(Number(text.replace(",", ".")) * GB);

  return Number.isSafeInteger(bytes) ? bytes : undefined;
};

/** How much room a person's photos take, and the form that limits it. */
export function PhotoStorage({ userId }: { readonly userId: UserId }) {
  const { core } = usePlatform();
  const room = usePlatformQuery(core.accounts.photoStorage.get, { userId });

  if (room.status === "loading") return <Muted>Loading…</Muted>;

  if (room.status === "error") {
    return <Failed message={describeFailure(room.error)} retry={room.retry} />;
  }

  return <PhotoLimit userId={userId} room={room.data} />;
}

/** What is typed as a limit, and the limit it was typed over. */
interface Draft {
  readonly text: string;
  readonly over: number | null;
}

/**
 * The field shows the limit that is set, as it changes, while nothing is typed. What is typed stays
 * until it is saved; an emptied field has nothing to keep.
 */
function PhotoLimit({ userId, room }: { readonly userId: UserId; readonly room: PhotoRoom }) {
  const { core } = usePlatform();
  const actions = useActions<"save">();
  const [draft, setDraft] = useState<Draft | null>(null);
  const { limitBytes } = room;

  if (draft?.text.trim() === "" && draft.over !== limitBytes) setDraft(null);

  const text = draft?.text ?? limitDraft(limitBytes);

  const save = async (bytes: number | null): Promise<void> => {
    const saved = await actions.run(
      "save",
      () => core.accounts.photoStorage.setLimit({ userId, bytes }),
      bytes === null ? "No limit on their photos" : "Limit saved",
    );

    // The new limit is here before the answer. What was typed during the save is still to be saved.
    if (saved !== undefined) setDraft((now) => (now?.text === text ? null : now));
  };

  return (
    <PhotoLimitView
      room={room}
      draft={text}
      busy={actions.running !== null}
      onChange={(typed) => setDraft({ text: typed, over: limitBytes })}
      onLimit={(bytes) => void save(bytes)}
    />
  );
}

/** What is taken, what is typed as the limit, and what saving it does. */
export interface PhotoLimitViewProps {
  readonly room: PhotoRoom;
  readonly draft: string;
  readonly busy: boolean;
  readonly onChange: (draft: string) => void;
  readonly onLimit: (bytes: number | null) => void;
}

/** The room a person's photos take, of their limit, and the field that sets it. */
export function PhotoLimitView({ room, draft, busy, onChange, onLimit }: PhotoLimitViewProps) {
  const field = useRef<HTMLInputElement>(null);
  const { limitBytes } = room;
  // A limit the command line set may be no number the field takes, and is not wrong for that.
  const bytes = draft === limitDraft(limitBytes) ? limitBytes : limitTyped(draft);

  /**
   * A button goes out of use once it did its work, so a key press on one goes on from the field. A
   * pointer leaves nothing focused.
   */
  const keepFocus = (event: MouseEvent): void => {
    if (event.detail === 0) field.current?.focus();
  };

  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();

        if (bytes !== undefined) onLimit(bytes);
      }}
    >
      <Muted>{`${roomText(room)} used`}</Muted>
      <TextField
        ref={field}
        label="Limit"
        inputMode="decimal"
        autoComplete="off"
        placeholder="No limit"
        className="max-w-80"
        trailing={<span className="font-sans text-label/label">GB</span>}
        value={draft}
        error={bytes === undefined ? "A number of GB, such as 50 or 2.5" : undefined}
        onChange={(event) => onChange(event.target.value)}
      />
      <div className="flex flex-wrap gap-2">
        <Button
          type="submit"
          size="xs"
          disabled={busy || bytes === undefined || bytes === limitBytes}
          onClick={keepFocus}
        >
          Save photo limit
        </Button>
        {limitBytes === null ? null : (
          <Button
            variant="ghost"
            size="xs"
            disabled={busy}
            onClick={(event) => {
              keepFocus(event);
              onLimit(null);
            }}
          >
            No limit
          </Button>
        )}
      </div>
    </form>
  );
}
