import type { MediaSegment, SegmentKind } from "@lar-media/contracts/segments";
import { usePlatform } from "@lar-media/sdk/react";
import { Button } from "@lar-media/ui/components/button";
import { Checkbox } from "@lar-media/ui/components/checkbox";
import { Dialog, DialogBody, DialogContent } from "@lar-media/ui/components/dialog";
import type { PlayerButton } from "@lar-media/ui/components/player-controls";
import { FieldError, TextField } from "@lar-media/ui/components/text-field";
import { keepsShortcutsProps } from "@lar-media/ui/lib/focus-policy";
import { useLiveValue } from "@lar-media/ui/lib/live-value";
import type { LiveValue } from "@lar-media/ui/lib/live-value";
import { ScissorsIcon } from "lucide-react";
import { useId, useRef, useState } from "react";
import type { ReactNode } from "react";

import { useAction } from "@/components/admin/action";
import { planSegmentEdit, segmentOrigin, segmentRange, segmentTime } from "@/lib/segment-edits";
import type { SegmentDraft, SegmentFile } from "@/lib/segment-edits";

interface Playback {
  readonly file: SegmentFile;
  readonly isEpisode: boolean;
  readonly position: LiveValue<number>;
  readonly seekTo: (seconds: number) => void;
}

const kinds: ReadonlyArray<SegmentKind> = ["intro", "recap", "credits", "preview", "commercial"];

const playhead = (position: LiveValue<number>): string => position.get().toFixed(3);

function Position({ position }: Pick<Playback, "position">) {
  const now = useLiveValue(position, (seconds) => Math.round(seconds * 1000));

  return <span className="tabular-nums">Playhead {segmentTime(now)}</span>;
}

function EditForm({
  file,
  position,
  isEpisode,
  seekTo,
  original,
  onCancel,
}: Playback & { readonly original: MediaSegment | null; readonly onCancel: () => void }) {
  const platform = usePlatform();
  const [snapshot] = useState(file);
  const optionId = useId();

  const [draft, setDraft] = useState<SegmentDraft>(() => ({
    kind: original?.kind ?? "intro",
    start: original === null ? playhead(position) : String(original.startMs / 1000),
    end: original === null ? "" : String(original.endMs / 1000),
    final: original?.kind === "credits" && original.final,
    seed: original?.kind === "intro" && original.source === "manual" && file.seed,
  }));

  const save = useAction(platform.movies.segments.edit, { quiet: true, onSuccess: onCancel });
  const plan = planSegmentEdit(snapshot, { action: "save", draft, original });
  const stale = file.revision !== snapshot.revision;

  const field = (edge: "start" | "end") => {
    const value = draft[edge];
    const seconds = Number(value);
    const update = (text: string) => setDraft({ ...draft, [edge]: text });

    return (
      <div className="flex flex-wrap items-end gap-2">
        <TextField
          className="min-w-24 flex-1"
          label={edge === "start" ? "Start (seconds)" : "End (seconds)"}
          type="number"
          inputMode="decimal"
          min={0}
          max={file.durationMs / 1000}
          step={0.001}
          value={value}
          onChange={(event) => update(event.target.value)}
        />
        <Button
          variant="subtle"
          size="sm"
          aria-label={`Set ${edge} here`}
          onClick={() => update(playhead(position))}
        >
          Set here
        </Button>
        <Button
          variant="ghost"
          size="sm"
          aria-label={`Seek to ${edge}`}
          disabled={value === "" || !(seconds >= 0 && seconds <= file.durationMs / 1000)}
          onClick={() => seekTo(seconds)}
        >
          Seek
        </Button>
      </div>
    );
  };

  return (
    <form
      className="flex flex-col gap-4"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();

        if (stale || save.pending || "error" in plan) return;

        void save.run({ fileId: file.fileId, revision: snapshot.revision, ...plan.changes });
      }}
    >
      <label className="flex flex-col gap-1.5">
        Segment type
        <select
          className="h-10 rounded-control border border-hairline bg-surface-raised px-3 capitalize"
          value={draft.kind}
          onChange={(event) => {
            const kind = kinds.find((candidate) => event.target.value === candidate);

            if (kind !== undefined) setDraft({ ...draft, kind });
          }}
        >
          {kinds.map((kind) => (
            <option key={kind} value={kind}>
              {kind}
            </option>
          ))}
        </select>
      </label>
      {field("start")}
      {draft.kind === "credits" && draft.final ? null : field("end")}
      {draft.kind === "credits" ? (
        <label htmlFor={optionId} className="flex items-center gap-2">
          <Checkbox
            id={optionId}
            checked={draft.final}
            onCheckedChange={(final) => setDraft({ ...draft, final })}
          />
          Final credits run to the end of the file
        </label>
      ) : null}
      {draft.kind === "intro" && isEpisode ? (
        <label htmlFor={optionId} className="flex items-center gap-2">
          <Checkbox
            id={optionId}
            checked={draft.seed}
            onCheckedChange={(seed) => setDraft({ ...draft, seed })}
          />
          Use this intro to find matches in this season
        </label>
      ) : null}
      {original !== null && original.source !== "manual" ? (
        <p className="text-text-muted">Saving hides the original detection on future scans.</p>
      ) : null}
      {stale && !save.pending ? (
        <FieldError>Segments changed. Cancel and reopen this edit.</FieldError>
      ) : save.error !== undefined ? (
        <FieldError>{save.error}</FieldError>
      ) : "error" in plan && (draft.end !== "" || (draft.kind === "credits" && draft.final)) ? (
        <FieldError>{plan.error}</FieldError>
      ) : null}
      <div className="flex justify-end gap-2">
        <Button variant="ghost" size="dialog" disabled={save.pending} onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" size="dialog" disabled={save.pending || stale || "error" in plan}>
          Save segment
        </Button>
      </div>
    </form>
  );
}

function SegmentPanel(props: Playback) {
  const { file, position, seekTo } = props;
  const platform = usePlatform();
  const [editing, setEditing] = useState<MediaSegment | null>();
  const apply = useAction(platform.movies.segments.edit, { quiet: true });
  const [error, setError] = useState<string>();

  const change = (action: Parameters<typeof planSegmentEdit>[1]) => {
    const plan = planSegmentEdit(file, action);

    if ("error" in plan) {
      setError(plan.error);

      return;
    }

    setError(undefined);
    void apply.run({ fileId: file.fileId, revision: file.revision, ...plan.changes });
  };

  return (
    <DialogBody className="gap-4 text-label/label">
      <p className="text-text-muted">
        <Position position={position} /> / {segmentTime(file.durationMs)}
      </p>
      {editing === undefined ? (
        <>
          <p>Changes apply to everyone watching this version.</p>
          <Button size="sm" onClick={() => setEditing(null)} disabled={apply.pending}>
            Add segment
          </Button>
          {file.segments.length === 0 ? <p className="text-text-muted">No segments yet.</p> : null}
          {file.segments.map((row) => (
            <div key={row.startMs} className="flex flex-col gap-2 border-t border-hairline pt-3">
              <p className="flex justify-between gap-2">
                <strong className="capitalize">
                  {row.kind === "credits" && row.final ? "Final credits" : row.kind}
                </strong>
                <span className="text-text-muted capitalize">{segmentOrigin(row, file.seed)}</span>
              </p>
              <button
                type="button"
                className="w-fit cursor-pointer tabular-nums hover:underline"
                title="Seek to start"
                onClick={() => seekTo(row.startMs / 1000)}
              >
                {segmentRange(row)}
              </button>
              <div className="flex gap-2">
                <Button
                  size="xs"
                  variant="subtle"
                  disabled={apply.pending}
                  onClick={() => setEditing(row)}
                >
                  Edit
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={apply.pending}
                  onClick={() => change({ action: "remove", original: row })}
                >
                  {row.source === "manual" ? "Remove" : "Hide detection"}
                </Button>
              </div>
            </div>
          ))}
          {file.suppressed.length > 0 ? (
            <>
              <p className="border-t border-hairline pt-4 text-text-muted">
                Hidden detections stay hidden on future scans unless allowed again.
              </p>
              {file.suppressed.map((row) => (
                <div
                  key={row.kind + segmentRange(row)}
                  className="flex flex-wrap items-center justify-between gap-2"
                >
                  <span className="capitalize tabular-nums">
                    {row.kind} · {segmentRange(row)}
                  </span>
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={apply.pending}
                    onClick={() => change({ action: "restore", original: row })}
                  >
                    Allow again
                  </Button>
                </div>
              ))}
            </>
          ) : null}
          {error !== undefined || apply.error !== undefined ? (
            <FieldError>{error ?? apply.error}</FieldError>
          ) : null}
        </>
      ) : (
        <EditForm {...props} original={editing} onCancel={() => setEditing(undefined)} />
      )}
    </DialogBody>
  );
}

/** A nonmodal drawer so the viewer can still seek and play while setting the boundaries. */
export function SegmentEditor({
  triggerButton: Trigger,
  container,
  open,
  onOpenChange,
  ...props
}: Playback & {
  readonly triggerButton: typeof PlayerButton;
  readonly container: HTMLElement | undefined;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}): ReactNode {
  const trigger = useRef<HTMLButtonElement>(null);

  if (!props.file.canEdit) return null;

  return (
    <>
      <Trigger
        ref={trigger}
        aria-label="Edit segments"
        title="Edit segments"
        aria-expanded={open}
        onClick={() => onOpenChange(!open)}
      >
        <ScissorsIcon strokeWidth={1.75} aria-hidden />
      </Trigger>
      <Dialog modal={false} disablePointerDismissal open={open} onOpenChange={onOpenChange}>
        <DialogContent
          {...keepsShortcutsProps}
          title="Edit segments"
          container={container}
          backdrop={false}
          finalFocus={trigger}
          className="dark top-4 right-4 left-auto w-100 translate-none"
        >
          <SegmentPanel key={props.file.fileId} {...props} />
        </DialogContent>
      </Dialog>
    </>
  );
}
