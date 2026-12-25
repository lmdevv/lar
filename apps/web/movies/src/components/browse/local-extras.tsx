import { useAllPages } from "@lar-media/ui/lib/pages";
import { usePlatform } from "@lar-media/sdk/react";
import { extraKinds, useExtraDraft, useExtras } from "@lar-media/sdk/react/extras";
import type { Extra } from "@lar-media/sdk/react/extras";
import { Button } from "@lar-media/ui/components/button";
import { Dialog, DialogBody, DialogContent, DialogFooter } from "@lar-media/ui/components/dialog";
import { FieldError, TextField } from "@lar-media/ui/components/text-field";
import { describeFailure } from "@lar-media/ui/lib/failure";
import { Link } from "@tanstack/react-router";
import { ChevronDownIcon, PlayIcon } from "lucide-react";
import type { TitleId } from "@/lib/catalog";
import { watchSearch } from "./play-target";
import { SelectMenu } from "./select-menu";

/** Bonus clips open in the same player as the main feature. */
export function LocalExtras({
  titleId,
  season = null,
}: {
  readonly titleId: TitleId;
  readonly season?: number | null;
}) {
  const page = useAllPages(usePlatform().movies.extras.list, (paginationOpts) => ({
    titleId,
    paginationOpts,
  }));

  const { groups, editing, setEditing } = useExtras(
    page.status === "ready" ? page.rows : [],
    season,
  );

  const close = () => setEditing(null);

  if (!groups.length) return null;

  return (
    <>
      {groups.map(({ name, rows }) => (
        <section key={name} aria-label={name} className="w-full px-4 pb-12 md:px-page-gutter">
          <div className="mx-auto flex max-w-content flex-col gap-3">
            <h2 className="text-heading font-semibold text-text">{name}</h2>
            <ul className="divide-y divide-hairline">
              {rows.map(({ extra, detail }) => (
                <li key={extra.fileId} className="flex items-center gap-3 py-1.5">
                  {extra.hidden ? (
                    <div className="min-w-0 flex-1 px-2 py-2">
                      <span className="text-text-muted">{extra.title}</span>
                      <p className="text-label/label text-text-muted">{detail}</p>
                    </div>
                  ) : (
                    <Link
                      className="group -mx-2 flex min-w-0 flex-1 items-center gap-3 rounded-control px-2 py-2 transition-colors hover:bg-text/6"
                      to="/watch/$titleId"
                      params={{ titleId }}
                      search={watchSearch(undefined, true, extra.fileId)}
                    >
                      <PlayIcon
                        aria-hidden
                        className="size-4 shrink-0 fill-current text-text-muted transition-colors group-hover:text-text"
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-semibold text-text">
                          {extra.title}
                        </span>
                        <span className="block text-label/label text-text-muted">{detail}</span>
                      </span>
                    </Link>
                  )}
                  {extra.canEdit ? (
                    <Button
                      variant="subtle"
                      aria-label={`Edit ${extra.title}`}
                      onClick={() => setEditing(extra)}
                    >
                      Edit
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
          </div>
        </section>
      ))}
      <Dialog
        open={editing !== null}
        onOpenChange={(open) => {
          if (!open) close();
        }}
      >
        <DialogContent title="Edit extra">
          {editing ? <Draft titleId={titleId} extra={editing} close={close} /> : null}
        </DialogContent>
      </Dialog>
    </>
  );
}

function Draft({
  titleId,
  extra,
  close,
}: {
  readonly titleId: TitleId;
  readonly extra: Extra;
  readonly close: () => void;
}) {
  const draft = useExtraDraft(titleId, extra, close);

  return (
    <>
      <DialogBody>
        <TextField
          label="Title"
          maxLength={255}
          value={draft.title}
          onChange={(event) => draft.setTitle(event.target.value)}
        />
        <SelectMenu
          label="Kind"
          options={extraKinds}
          value={draft.kind}
          onChange={draft.setKind}
          className="gap-2 py-3"
        >
          Kind · {extraKinds.find((option) => option.value === draft.kind)?.label}{" "}
          <ChevronDownIcon className="size-4" aria-hidden />
        </SelectMenu>
        <TextField
          label="Order"
          value={draft.order}
          onChange={(event) => draft.setOrder(event.target.value)}
        />
        {draft.failure === null ? null : <FieldError>{describeFailure(draft.failure)}</FieldError>}
      </DialogBody>
      <DialogFooter>
        <Button variant="secondary" disabled={draft.disabled} onClick={() => void draft.save(true)}>
          {extra.hidden ? "Restore" : "Hide"}
        </Button>
        <Button disabled={draft.disabled} onClick={() => void draft.save(false)}>
          Save
        </Button>
      </DialogFooter>
    </>
  );
}
