import { Button } from "@lar-media/ui/components/button";
import { DialogBody, DialogFooter } from "@lar-media/ui/components/dialog";
import { TextField } from "@lar-media/ui/components/text-field";
import { describeFailure, toastFailure } from "@lar-media/ui/lib/failure";
import { useState } from "react";

import { useOpening } from "@/view/use-opening";

/** The longest name the server takes. */
const LONGEST = 120;

/**
 * The body of a dialog that names an album. It stays open, with what went wrong, when the name could
 * not be saved. The name is saved also when the dialog is closed before the server has answered.
 *
 * @param open - Whether the dialog is open.
 * @param action - What its button says.
 * @param onSave - Saves the name, whatever is open by the time it is.
 * @param onSaved - Closes the dialog. It is called only while the dialog is still open.
 */
export function NameForm<Saved>({
  open,
  initial = "",
  action,
  onSave,
  onSaved,
}: {
  readonly open: boolean;
  readonly initial?: string;
  readonly action: string;
  readonly onSave: (name: string) => Promise<Saved>;
  readonly onSaved: (saved: Saved) => void | Promise<void>;
}) {
  const [name, setName] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const opening = useOpening(open);
  const trimmed = name.trim();

  const save = async (): Promise<void> => {
    const isStillOpen = opening();

    setSaving(true);
    setError(undefined);

    try {
      const saved = await onSave(trimmed);

      if (isStillOpen()) await onSaved(saved);
    } catch (cause) {
      if (isStillOpen()) setError(describeFailure(cause));
      else toastFailure(cause);
    } finally {
      setSaving(false);
    }
  };

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();

        if (trimmed !== "" && !saving) void save();
      }}
    >
      <DialogBody>
        <TextField
          label="Name"
          value={name}
          onChange={({ target }) => setName(target.value)}
          maxLength={LONGEST}
          autoComplete="off"
          autoFocus
          error={error}
        />
      </DialogBody>
      <DialogFooter>
        <Button type="submit" size="dialog" disabled={trimmed === "" || saving}>
          {action}
        </Button>
      </DialogFooter>
    </form>
  );
}
