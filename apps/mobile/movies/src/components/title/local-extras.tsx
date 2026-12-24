import { useAllPages } from "@lar-media/mobile-core/pages";
import { usePlatform } from "@lar-media/sdk/react";
import { describeFailure } from "@lar-media/mobile-core/failure";
import { extraKinds, useExtraDraft, useExtras } from "@lar-media/sdk/react/extras";
import type { Extra } from "@lar-media/sdk/react/extras";
import { router } from "expo-router";
import { Pencil, Play } from "lucide-react-native";
import { Modal, ScrollView, View } from "react-native";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { ListRow } from "@/components/ui/list-row";
import { NavHeader } from "@/components/ui/nav-header";
import { Screen } from "@/components/ui/screen";
import { Text } from "@/components/ui/text";
import { TextField } from "@/components/ui/text-field";
import type { TitleId } from "@lar-media/movies-core/catalog";
import { watchHref } from "@/lib/routes";

/** The open season's clips and the rest of this title's extras. */
export function LocalExtras({
  titleId,
  season,
}: {
  readonly titleId: TitleId;
  readonly season: number | null;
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

  return (
    <>
      {groups.map(({ name, rows }) => (
        <View key={name} className="gap-2">
          <Text variant="heading" accessibilityRole="header">
            {name}
          </Text>
          {rows.map(({ extra, detail }) => (
            <View key={extra.fileId} className="flex-row items-center gap-2">
              <View className="flex-1">
                <ListRow
                  title={extra.title}
                  subtitle={detail}
                  chevron={false}
                  icon={extra.hidden ? undefined : Play}
                  onPress={
                    extra.hidden
                      ? undefined
                      : () =>
                          router.push(
                            watchHref({ titleId, fileId: extra.fileId, start: "beginning" }),
                          )
                  }
                />
              </View>
              {extra.canEdit ? (
                <IconButton
                  label={`Edit ${extra.title}`}
                  icon={Pencil}
                  onPress={() => setEditing(extra)}
                />
              ) : null}
            </View>
          ))}
        </View>
      ))}
      {editing ? (
        <Modal presentationStyle="pageSheet" animationType="slide" onRequestClose={close}>
          <Screen header={<NavHeader title="Edit extra" onBack={close} />}>
            <Draft titleId={titleId} extra={editing} close={close} />
          </Screen>
        </Modal>
      ) : null}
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
    <ScrollView
      automaticallyAdjustKeyboardInsets
      keyboardShouldPersistTaps="handled"
      contentContainerClassName="gap-4 px-5 pb-12"
    >
      <TextField label="Title" maxLength={255} value={draft.title} onChangeText={draft.setTitle} />
      <TextField
        label="Order"
        keyboardType="numbers-and-punctuation"
        value={draft.order}
        onChangeText={draft.setOrder}
      />
      <Text variant="label" tone="muted">
        Kind
      </Text>
      <View>
        {extraKinds.map(({ value, label }) => (
          <ListRow
            key={value}
            title={label}
            selected={draft.kind === value}
            chevron={false}
            detail={draft.kind === value ? "Selected" : undefined}
            onPress={() => draft.setKind(value)}
          />
        ))}
      </View>
      {draft.failure === null ? null : <Text tone="danger">{describeFailure(draft.failure)}</Text>}
      <Button label="Save" disabled={draft.disabled} onPress={() => void draft.save(false)} />
      <Button
        label={extra.hidden ? "Restore" : "Hide"}
        variant="secondary"
        disabled={draft.disabled}
        onPress={() => void draft.save(true)}
      />
    </ScrollView>
  );
}
