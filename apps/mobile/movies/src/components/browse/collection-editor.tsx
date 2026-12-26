import { describeFailure } from "@lar-media/mobile-core/failure";
import { useCollectionDraft } from "@lar-media/sdk/react/collection";
import { router } from "expo-router";
import { ArrowDown, ArrowUp, Image, Plus, X } from "lucide-react-native";
import { useState } from "react";
import { Alert, Modal, ScrollView, View } from "react-native";

import { useMovieLibraries } from "@/components/browse/libraries";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { NavHeader } from "@/components/ui/nav-header";
import { Screen } from "@/components/ui/screen";
import { Text } from "@/components/ui/text";
import { TextField } from "@/components/ui/text-field";
import type { Collection, CollectionId } from "@lar-media/movies-core/catalog";
import { useMe } from "@/session/me";

/** Offers creation even when the library has no collections to browse. */
export function NewCollection() {
  const libraries = useMovieLibraries();
  const me = useMe();

  return me.scopes.includes("movies:edit") &&
    libraries.status === "ready" &&
    libraries.rows.some((library) => library.level === "manage" || library.level === "edit") ? (
    <CollectionEditor />
  ) : null;
}

/** Opens a new draft for creation or for the collection on this screen. */
export function CollectionEditor({ collection }: { readonly collection?: Collection }) {
  const [open, setOpen] = useState(false);
  const label = collection === undefined ? "New Collection" : "Edit Collection";
  const close = () => setOpen(false);

  return (
    <>
      <Button
        label={label}
        variant="secondary"
        icon={collection === undefined ? Plus : undefined}
        onPress={() => setOpen(true)}
      />
      {open ? (
        <Modal presentationStyle="pageSheet" animationType="slide" onRequestClose={close}>
          <Screen header={<NavHeader title={label} onBack={close} />}>
            <Draft collection={collection} close={close} />
          </Screen>
        </Modal>
      ) : null}
    </>
  );
}

function Draft({
  collection,
  close,
}: {
  readonly collection: Collection | undefined;
  readonly close: () => void;
}) {
  const draft = useCollectionDraft(collection);

  const done = (id: CollectionId | null) => {
    close();

    if (id === null) router.dismissTo("/collections");
    else if (collection === undefined) router.push(`/collection/${id}`);
  };

  return (
    <ScrollView
      automaticallyAdjustKeyboardInsets
      keyboardShouldPersistTaps="handled"
      contentContainerClassName="gap-4 px-5 pb-12"
    >
      <TextField label="Name" maxLength={200} value={draft.name} onChangeText={draft.setName} />
      <TextField
        label="Overview"
        maxLength={2000}
        value={draft.overview}
        onChangeText={draft.setOverview}
      />
      <TextField
        label="Add Movies and Shows"
        placeholder="Search by title"
        value={draft.search}
        onChangeText={draft.setSearch}
      />
      {draft.noMatches ? <Text tone="muted">No other titles found</Text> : null}
      {draft.choices.map((title) => (
        <Button
          key={title.id}
          variant="secondary"
          label={`Add ${title.name} · ${title.year ?? title.kind}`}
          onPress={() => draft.add(title)}
        />
      ))}
      {draft.titles.map((title, index) => (
        <View key={title.id} className="flex-row items-center gap-1">
          <Text className="flex-1" numberOfLines={2}>
            {index + 1}. {title.name}
          </Text>
          {title.artwork.poster !== null || title.artwork.backdrop !== null ? (
            <IconButton
              icon={Image}
              label={`Use artwork from ${title.name}`}
              accessibilityState={{ selected: draft.artwork === title.id }}
              className={draft.artwork === title.id ? "bg-accent" : ""}
              onPress={() => draft.setArtwork(draft.artwork === title.id ? null : title.id)}
            />
          ) : null}
          <IconButton
            icon={ArrowUp}
            label={`Move ${title.name} up`}
            disabled={index === 0}
            className={index === 0 ? "opacity-40" : ""}
            onPress={() => draft.move(index, -1)}
          />
          <IconButton
            icon={ArrowDown}
            label={`Move ${title.name} down`}
            disabled={index === draft.titles.length - 1}
            className={index === draft.titles.length - 1 ? "opacity-40" : ""}
            onPress={() => draft.move(index, 1)}
          />
          <IconButton icon={X} label={`Remove ${title.name}`} onPress={() => draft.remove(title)} />
        </View>
      ))}
      {draft.failure === null ? null : <Text tone="danger">{describeFailure(draft.failure)}</Text>}
      <Button
        label="Save Collection"
        disabled={!draft.canSave}
        busy={draft.busy}
        onPress={() => void draft.submit("save", done)}
      />
      {collection === undefined ? null : (
        <Button
          label="Delete Collection"
          variant="plainDestructive"
          disabled={draft.busy}
          onPress={() =>
            Alert.alert(`Delete “${collection.name}”?`, "All titles stay in your library.", [
              { text: "Cancel", style: "cancel" },
              {
                text: "Delete",
                style: "destructive",
                onPress: () => void draft.submit("delete", done),
              },
            ])
          }
        />
      )}
    </ScrollView>
  );
}
