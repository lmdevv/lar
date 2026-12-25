import { usePlatform } from "@lar-media/sdk/react";
import { Button } from "@lar-media/ui/components/button";
import { Skeleton } from "@lar-media/ui/components/skeleton";
import { TextField } from "@lar-media/ui/components/text-field";
import { Link } from "@tanstack/react-router";
import { ChevronRightIcon } from "lucide-react";
import { useId, useState } from "react";
import type { ReactNode } from "react";

import { PageHeader } from "@/components/page-header";

import { useActions } from "./action";
import { RemoteLyricsSetting } from "./lyrics";
import { usePages } from "@lar-media/ui/lib/pages";
import type { Paged } from "@lar-media/ui/lib/pages";
import { ItemRow, ListSkeleton, PagedList, Section, SelectField, pageArgs } from "./parts";
import type { Choice } from "./parts";
import type { Level, Library, LibraryKind } from "./types";

export const KIND_LABELS: Readonly<Record<LibraryKind, string>> = {
  movies: "Movies",
  music: "Music",
};

export const LEVEL_LABELS: Readonly<Record<Level, string>> = {
  view: "Can view",
  edit: "Can edit",
  manage: "Manages",
};

const KIND_CHOICES: ReadonlyArray<Choice<LibraryKind>> = [
  { value: "movies", label: "Movies" },
  { value: "music", label: "Music" },
];

/** The folders typed one per line, without blank lines. */
export const foldersOf = (text: string): Array<string> =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");

/** A new library as the form holds it. */
export interface NewLibrary {
  readonly name: string;
  readonly kind: LibraryKind;
  readonly folders: string;
}

const EMPTY_LIBRARY: NewLibrary = { name: "", kind: "movies", folders: "" };

/** Libraries: the ones shared with this admin, and a form to make one from server folders. */
export function LibrariesScreen() {
  const platform = usePlatform();

  const libraries = usePages(platform.core.libraries.list, pageArgs);
  const actions = useActions<"create">();
  const [draft, setDraft] = useState<NewLibrary>(EMPTY_LIBRARY);

  const create = async (): Promise<void> => {
    const name = draft.name.trim();

    const made = await actions.run(
      "create",
      () =>
        platform.core.libraries.create({
          name,
          kind: draft.kind,
          folders: foldersOf(draft.folders),
        }),
      `Created ${name}. Its first scan is queued.`,
    );

    if (made !== undefined) setDraft(EMPTY_LIBRARY);
  };

  return (
    <LibrariesView
      libraries={libraries}
      draft={draft}
      creating={actions.running === "create"}
      onDraft={setDraft}
      onCreate={() => void create()}
      lyrics={<RemoteLyricsSetting />}
      renderNameLink={(library) => (
        <Link
          to="/admin/libraries/$libraryId"
          params={{ libraryId: library.libraryId }}
          className="after:absolute after:inset-0"
        >
          {library.name}
        </Link>
      )}
    />
  );
}

/** The libraries page while its list loads. */
export function LibrariesSkeleton() {
  return (
    <>
      <PageHeader title="Libraries" />
      <ListSkeleton label="Libraries" />
      <Section title="Add a library">
        <div aria-hidden className="flex flex-col gap-4 md:max-w-120">
          {[0, 1].map((field) => (
            <div key={field} className="flex flex-col gap-1.5">
              <Skeleton className="h-4 w-16 rounded-bar" />
              <Skeleton className="h-11 w-full rounded-control" />
            </div>
          ))}
          <div className="flex flex-col gap-1.5">
            <Skeleton className="h-4 w-32 rounded-bar" />
            <Skeleton className="h-21 w-full rounded-control" />
          </div>
          <Skeleton className="h-8 w-28 rounded-control" />
        </div>
      </Section>
    </>
  );
}

/** The libraries list and the new-library form. */
export function LibrariesView({
  libraries,
  draft,
  creating,
  onDraft,
  onCreate,
  lyrics,
  renderNameLink,
}: {
  readonly libraries: Paged<Library>;
  readonly draft: NewLibrary;
  readonly creating: boolean;
  readonly onDraft: (draft: NewLibrary) => void;
  readonly onCreate: () => void;
  /** Music's lyrics lookups switch, shown with the libraries. */
  readonly lyrics?: ReactNode;
  /** The library's name, linked to its page. */
  readonly renderNameLink: (library: Library) => ReactNode;
}) {
  const ready = draft.name.trim() !== "" && foldersOf(draft.folders).length > 0;

  return (
    <>
      <PageHeader title="Libraries" />
      <PagedList
        label="Libraries"
        list={libraries}
        empty="No library is shared with you."
        rowKey={(library) => library.libraryId}
      >
        {(library) => (
          <div className="group relative -mx-2 rounded-control px-2 transition-colors hover:bg-text/5">
            <ItemRow
              title={renderNameLink(library)}
              facts={`${KIND_LABELS[library.kind]} · ${LEVEL_LABELS[library.level]}`}
              actions={
                <ChevronRightIcon
                  className="size-4 shrink-0 text-text-muted transition-transform group-hover:translate-x-0.5 group-hover:text-text"
                  strokeWidth={1.75}
                  aria-hidden
                />
              }
            />
          </div>
        )}
      </PagedList>
      <Section title="Add a library">
        <form
          className="flex flex-col gap-4 md:max-w-120"
          onSubmit={(event) => {
            event.preventDefault();

            if (ready) onCreate();
          }}
        >
          <TextField
            label="Name"
            value={draft.name}
            onChange={(event) => onDraft({ ...draft, name: event.target.value })}
          />
          <SelectField
            label="Kind"
            value={draft.kind}
            options={KIND_CHOICES}
            onChange={(kind) => onDraft({ ...draft, kind })}
          />
          <FoldersField
            value={draft.folders}
            onChange={(folders) => onDraft({ ...draft, folders })}
          />
          <div>
            <Button type="submit" size="xs" disabled={creating || !ready}>
              Add library
            </Button>
          </div>
        </form>
      </Section>
      {lyrics}
    </>
  );
}

/** Folders on the server, one absolute path per line. */
export function FoldersField({
  value,
  onChange,
}: {
  readonly value: string;
  readonly onChange: (value: string) => void;
}) {
  const id = useId();

  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="font-sans text-label/4 font-medium text-text-muted">
        Folders, one per line
      </label>
      <textarea
        id={id}
        rows={3}
        spellCheck={false}
        value={value}
        placeholder="/srv/media/movies"
        onChange={(event) => onChange(event.target.value)}
        className="w-full min-w-0 rounded-control border border-hairline bg-surface-raised px-3.5 py-2.5 font-mono text-label/label text-text caret-accent placeholder:text-text-muted"
      />
    </div>
  );
}
