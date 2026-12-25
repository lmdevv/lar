import { useCollectionDraft } from "@lar-media/sdk/react/collection";
import { Button } from "@lar-media/ui/components/button";
import { Dialog, DialogBody, DialogContent, DialogFooter } from "@lar-media/ui/components/dialog";
import { FieldError, TextField } from "@lar-media/ui/components/text-field";
import { describeFailure } from "@lar-media/ui/lib/failure";
import { useNavigate } from "@tanstack/react-router";
import { ArrowDownIcon, ArrowUpIcon, ImageIcon, XIcon } from "lucide-react";
import { useState } from "react";

import type { Collection, CollectionId } from "@/lib/catalog";
import { useMovieLibraries } from "@/lib/libraries";
import { useScopes } from "@/session/session";

/** Opens a fresh draft on each visit, keeping live updates out of the edited order. */
export function CollectionEditor({ collection }: { readonly collection?: Collection }) {
  const [open, setOpen] = useState(false);
  const label = collection === undefined ? "New collection" : "Edit collection";

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <Button
        className="self-start"
        variant={collection === undefined ? "primary" : "subtle"}
        onClick={() => setOpen(true)}
      >
        {label}
      </Button>
      <DialogContent title={label}>
        {open ? <Draft collection={collection} close={() => setOpen(false)} /> : null}
      </DialogContent>
    </Dialog>
  );
}

/** Offers creation only where the caller can edit a movies library. */
export function NewCollection() {
  const libraries = useMovieLibraries();
  const scopes = useScopes();

  return scopes.has("movies:edit") &&
    libraries.status === "ready" &&
    libraries.rows.some((library) => library.level === "manage" || library.level === "edit") ? (
    <CollectionEditor />
  ) : null;
}

function Draft({
  collection,
  close,
}: {
  readonly collection: Collection | undefined;
  readonly close: () => void;
}) {
  const draft = useCollectionDraft(collection);
  const [deleting, setDeleting] = useState(false);
  const navigate = useNavigate();

  const done = (collectionId: CollectionId | null) => {
    close();

    if (collectionId === null) void navigate({ to: "/collections", replace: true });
    else if (collection === undefined)
      void navigate({ to: "/collection/$collectionId", params: { collectionId } });
  };

  return (
    <>
      <DialogBody>
        {deleting ? (
          <p>Delete “{collection?.name}”? All titles stay in your library.</p>
        ) : (
          <>
            <TextField
              label="Name"
              maxLength={200}
              value={draft.name}
              onChange={(event) => draft.setName(event.target.value)}
            />
            <TextField
              label="Overview"
              maxLength={2000}
              value={draft.overview}
              onChange={(event) => draft.setOverview(event.target.value)}
            />
            <div className="flex flex-col gap-2">
              <TextField
                label="Add movies and shows"
                placeholder="Search by title"
                value={draft.search}
                onChange={(event) => draft.setSearch(event.target.value)}
              />
              {draft.noMatches ? <p className="text-text-muted">No other titles found</p> : null}
              {draft.choices.length === 0 ? null : (
                <div className="flex flex-col divide-y divide-hairline rounded-control border border-hairline bg-surface-raised">
                  {draft.choices.map((title) => (
                    <button
                      key={title.id}
                      type="button"
                      onClick={() => draft.add(title)}
                      className="flex min-h-9 w-full cursor-pointer items-center justify-between gap-2 px-3 py-2 text-left text-label/label text-text transition-colors first:rounded-t-control last:rounded-b-control hover:bg-text/6"
                    >
                      <span className="truncate">
                        Add {title.name} · {title.year ?? title.kind}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
            {draft.titles.length === 0 ? null : (
              <ol className="flex flex-col divide-y divide-hairline rounded-control border border-hairline">
                {draft.titles.map((title, index) => (
                  <li key={title.id} className="flex items-center gap-1 px-3 py-1.5">
                    <span className="min-w-0 flex-1 truncate">
                      {index + 1}. {title.name}
                    </span>
                    {title.artwork.poster !== null || title.artwork.backdrop !== null ? (
                      <Button
                        size="sm"
                        variant={draft.artwork === title.id ? "primary" : "ghost"}
                        aria-label={`Use artwork from ${title.name}`}
                        aria-pressed={draft.artwork === title.id}
                        title="Use as collection artwork"
                        onClick={() =>
                          draft.setArtwork(draft.artwork === title.id ? null : title.id)
                        }
                      >
                        <ImageIcon />
                      </Button>
                    ) : null}
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={`Move ${title.name} up`}
                      disabled={index === 0}
                      onClick={() => draft.move(index, -1)}
                    >
                      <ArrowUpIcon />
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={`Move ${title.name} down`}
                      disabled={index === draft.titles.length - 1}
                      onClick={() => draft.move(index, 1)}
                    >
                      <ArrowDownIcon />
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={`Remove ${title.name}`}
                      onClick={() => draft.remove(title)}
                    >
                      <XIcon />
                    </Button>
                  </li>
                ))}
              </ol>
            )}
          </>
        )}
        {draft.failure === null ? null : <FieldError>{describeFailure(draft.failure)}</FieldError>}
      </DialogBody>
      <DialogFooter>
        {deleting ? (
          <>
            <Button variant="ghost" onClick={() => setDeleting(false)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={draft.busy}
              onClick={() => void draft.submit("delete", done)}
            >
              Delete collection
            </Button>
          </>
        ) : (
          <>
            {collection === undefined ? null : (
              <Button variant="destructive" disabled={draft.busy} onClick={() => setDeleting(true)}>
                Delete
              </Button>
            )}
            <Button disabled={!draft.canSave} onClick={() => void draft.submit("save", done)}>
              Save collection
            </Button>
          </>
        )}
      </DialogFooter>
    </>
  );
}
