/**
 * Who is using a shared TV (ADR 0006): the household as cubes, and the unlock screen for a person
 * who locks theirs.
 */
import type { SharedPickerTile, SharedPickerView } from "@lar-media/mobile-core/shared-device";
import { tileUnlockOptions } from "@lar-media/mobile-core/shared-device";
import type { SharedDevicePickerControls } from "@lar-media/mobile-core/shared-device-react";
import { useEffect, useRef, useState } from "react";
import {
  Animated,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TVFocusGuideView,
  View,
} from "react-native";

import { CONTROL_BLEED, FocusButton } from "../controls";
import { LoadingCube, PersonCube } from "../cube";
import { TvTextField } from "../field";
import { useFocusLift } from "../focus";
import { TvIcon } from "../icons";
import type { TvIconName } from "../icons";
import { TV_MARGIN_X, TvScreen } from "../layout";
import { useMenuBack } from "../remote";
import { FOCUS_FILL, FOCUS_INK, useTvTheme } from "../theme";
import { useTvSetupContext } from "../tv-setup";
import { TYPE } from "../type";
import {
  appendCodeDigit,
  backspaceCodeDigit,
  isValidUnlockCode,
  UNLOCK_CODE_MIN_LENGTH,
} from "../unlock-code";

const TILE_CUBE = 256;

const DIGIT_ROWS = [
  ["1", "2", "3"],
  ["4", "5", "6"],
  ["7", "8", "9"],
] as const;

/** Props for `TvUserPickerScreen`. */
export interface TvUserPickerScreenProps {
  /** Asks who is using the TV, in the product's words. */
  readonly question: string;
  readonly picker: SharedPickerView;
  readonly controls: SharedDevicePickerControls;
  readonly onChangeServer: () => void;
}

/** Shows household user tiles and handles unlock code, phone approval, and password proofs. */
export function TvUserPickerScreen({
  question,
  picker,
  controls,
  onChangeServer,
}: TvUserPickerScreenProps) {
  const { connected } = useTvSetupContext();

  // An iPhone that set this TV up waits for a sign-in code, and this screen needs none.
  useEffect(() => {
    connected();
  }, [connected]);

  const theme = useTvTheme();
  const [selectedUserId, setSelectedUserId] = useState<SharedPickerTile["userId"] | null>(null);
  const [selectedProverId, setSelectedProverId] = useState<SharedPickerTile["userId"] | null>(null);
  const [credentialScope, setCredentialScope] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [showProvers, setShowProvers] = useState(false);
  /** The unlocked tile that was pressed last, so a second press on it does not restart it. */
  const openingRef = useRef<SharedPickerTile["userId"] | null>(null);

  const selected =
    selectedUserId === null
      ? null
      : (picker.tiles.find((tile) => tile.userId === selectedUserId) ?? null);

  const options = selected === null ? null : tileUnlockOptions(selected, picker.tiles);

  const activeProver =
    selected === null || options === null
      ? null
      : ((selectedProverId === null
          ? undefined
          : options.eligibleProvers.find((prover) => prover.userId === selectedProverId)) ??
        options.eligibleProvers.find((prover) => prover.userId === selected.userId) ??
        options.eligibleProvers[0] ??
        selected);

  const nextCredentialScope =
    selected === null || options === null || activeProver === null
      ? null
      : `${selected.userId}:${activeProver.userId}:${options.open ? "open" : "locked"}`;

  if (credentialScope !== nextCredentialScope) {
    setCredentialScope(nextCredentialScope);
    setCode("");
    setPassword("");
  }

  const resetUnlock = () => {
    setSelectedUserId(null);
    setSelectedProverId(null);
    setShowProvers(false);
    setCode("");
    setPassword("");
    setShowPassword(false);
    controls.cancelApprovalWait();
    controls.clearError();
  };

  const leavePassword = () => {
    setPassword("");
    setShowPassword(false);
    controls.cancelApprovalWait();
    controls.clearError();
  };

  const onPasswordStep =
    showPassword && options?.canUsePassword === true && controls.pendingApproval === null;

  useMenuBack(selected === null ? null : onPasswordStep ? leavePassword : resetUnlock);

  const handleTilePress = (tile: SharedPickerTile) => {
    if (controls.busy && openingRef.current === tile.userId) return;

    openingRef.current = null;
    controls.cancelApprovalWait();
    controls.clearError();

    if (tile.lock.state === "open") {
      openingRef.current = tile.userId;
      void controls.openTile(tile.userId);

      return;
    }

    setSelectedUserId(tile.userId);
    setSelectedProverId(null);
    setShowProvers(false);
    setCode("");
    setPassword("");
    setShowPassword(false);
  };

  if (selected !== null && options !== null && activeProver !== null) {
    const proves = options.eligibleProvers.includes(activeProver);
    const activeProverHasCode = proves && activeProver.code === "ready";
    const activeProverLockedOut = proves && activeProver.code === "off";
    const waiting = controls.pendingApproval;

    const submitCode = () => {
      if (!isValidUnlockCode(code) || controls.busy) return;

      const submitted = code;

      setCode("");
      void controls.openTile(selected.userId, {
        kind: "code",
        by: activeProver.userId,
        code: submitted,
      });
    };

    const submitPassword = () => {
      if (password === "" || controls.busy) return;

      const submitted = password;

      setPassword("");
      void controls.openTile(selected.userId, {
        kind: "password",
        by: activeProver.userId,
        password: submitted,
      });
    };

    const askApproval = () => {
      if (options.approvalIntent === null) return;

      const ask =
        options.approvalIntent === "leave"
          ? ({ intent: "leave" } as const)
          : ({ intent: "open", userId: selected.userId } as const);

      void controls.requestApproval(ask, selected.userId);
    };

    const showsKeypad = activeProverHasCode && !showPassword && waiting === null;

    return (
      <TvScreen field="calm" padded>
        <View style={styles.unlock}>
          <View style={styles.person}>
            <PersonCube name={selected.username} size={260} />
            <Text style={[TYPE.hero, styles.personName, { color: theme.text }]} numberOfLines={1}>
              {selected.username}
            </Text>

            {options.eligibleProvers.length < 2 ? null : activeProver.userId === selected.userId &&
              !showProvers ? (
              <View style={styles.provers}>
                <FocusButton label="Someone else" muted onPress={() => setShowProvers(true)} />
              </View>
            ) : (
              <TVFocusGuideView autoFocus style={styles.provers}>
                {options.eligibleProvers.map((prover) => (
                  <FocusButton
                    key={prover.userId}
                    label={prover.username}
                    muted={prover.userId !== activeProver.userId}
                    selected={prover.userId === activeProver.userId}
                    preferredFocus={showProvers && prover.userId === activeProver.userId}
                    onPress={() => {
                      setSelectedProverId(prover.userId);
                      setCode("");
                      setPassword("");
                      controls.clearError();
                    }}
                  />
                ))}
              </TVFocusGuideView>
            )}

            {activeProverLockedOut ? (
              <Text style={[TYPE.body, { color: theme.danger }]}>
                Too many wrong codes. Use another way in.
              </Text>
            ) : null}
            {controls.error === null ? null : (
              <Text style={[TYPE.body, { color: theme.danger }]}>{controls.error}</Text>
            )}

            <View style={styles.provers}>
              <FocusButton label="Back" muted onPress={resetUnlock} />
            </View>
          </View>

          <View style={styles.proof}>
            {waiting !== null ? (
              <View style={styles.waiting}>
                <LoadingCube size={120} label="Waiting for approval" />
                <Text style={[TYPE.heading, { color: theme.text }]}>
                  Approve on your phone or browser
                </Text>
                <View style={styles.actions}>
                  <FocusButton
                    label="Check again"
                    preferredFocus
                    disabled={controls.busy}
                    onPress={() => {
                      void controls.retryPendingApproval();
                    }}
                  />
                  <FocusButton label="Cancel" onPress={resetUnlock} />
                </View>
              </View>
            ) : onPasswordStep ? (
              <View>
                <TvTextField
                  kind="password"
                  preferredFocus
                  placeholder={`${activeProver.username}'s password`}
                  value={password}
                  onChange={setPassword}
                  onSubmit={submitPassword}
                />
                <View style={[styles.actions, styles.passwordActions]}>
                  <FocusButton
                    label={controls.busy ? "Unlocking…" : "Unlock"}
                    disabled={controls.busy || password === ""}
                    onPress={submitPassword}
                  />
                  <FocusButton label="Cancel" onPress={leavePassword} />
                </View>
              </View>
            ) : (
              <>
                {showsKeypad ? (
                  <Keypad
                    code={code}
                    disabled={controls.busy}
                    onChange={setCode}
                    onSubmit={submitCode}
                  />
                ) : null}
                <View style={showsKeypad ? styles.otherWays : styles.onlyWays}>
                  {selected.lock.state === "open" ? (
                    <FocusButton
                      label={`Open ${selected.username}`}
                      preferredFocus
                      disabled={controls.busy}
                      onPress={() => {
                        void controls.openTile(selected.userId);
                      }}
                    />
                  ) : (
                    <FocusButton
                      label={
                        options.approvalIntent === "leave" ? "Ask an adult's phone" : "Use my phone"
                      }
                      icon="phone"
                      preferredFocus={!activeProverHasCode}
                      disabled={controls.busy}
                      onPress={askApproval}
                    />
                  )}
                  {options.canUsePassword ? (
                    <FocusButton
                      label="Password"
                      icon="key"
                      disabled={controls.busy}
                      onPress={() => {
                        setPassword("");
                        setShowPassword(true);
                      }}
                    />
                  ) : null}
                </View>
              </>
            )}
          </View>
        </View>
      </TvScreen>
    );
  }

  return (
    <TvScreen field="calm">
      <View style={styles.picker}>
        <Text style={[TYPE.hero, styles.question, { color: theme.text }]}>{question}</Text>

        <TVFocusGuideView autoFocus>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.people}
          >
            {picker.tiles.map((tile, index) => (
              <Person
                key={tile.userId}
                tile={tile}
                preferredFocus={index === 0}
                onPress={() => handleTilePress(tile)}
              />
            ))}
          </ScrollView>
        </TVFocusGuideView>

        {controls.error === null ? null : (
          <Text style={[TYPE.body, styles.pickerError, { color: theme.danger }]}>
            {controls.error}
          </Text>
        )}
      </View>

      <View style={styles.pickerFooter}>
        <FocusButton label="Change server" muted onPress={onChangeServer} />
      </View>
    </TvScreen>
  );
}

function Keypad({
  code,
  disabled,
  onChange,
  onSubmit,
}: {
  readonly code: string;
  readonly disabled: boolean;
  readonly onChange: (next: (code: string) => string) => void;
  readonly onSubmit: () => void;
}) {
  const theme = useTvTheme();
  const slots = Math.max(UNLOCK_CODE_MIN_LENGTH, code.length);

  return (
    <View style={styles.keypad}>
      <View
        accessible
        accessibilityLabel={`${String(code.length)} digits entered`}
        style={styles.dots}
      >
        {Array.from({ length: slots }, (_, slot) => (
          <View
            key={slot}
            style={[
              styles.dot,
              { borderColor: theme.textMuted },
              slot < code.length ? { backgroundColor: theme.text, borderColor: theme.text } : null,
            ]}
          />
        ))}
      </View>
      <TVFocusGuideView autoFocus>
        {DIGIT_ROWS.map((row) => (
          <View key={row[0]} style={styles.keyRow}>
            {row.map((digit) => (
              <Key
                key={digit}
                label={digit}
                preferredFocus={digit === "1"}
                disabled={disabled}
                onPress={() => onChange((current) => appendCodeDigit(current, digit))}
              />
            ))}
          </View>
        ))}
        <View style={styles.keyRow}>
          <Key
            label="Delete"
            icon="backspace"
            disabled={disabled || code === ""}
            onPress={() => onChange(backspaceCodeDigit)}
          />
          <Key
            label="0"
            disabled={disabled}
            onPress={() => onChange((current) => appendCodeDigit(current, "0"))}
          />
          <Key
            label="Unlock"
            icon="check"
            disabled={disabled || !isValidUnlockCode(code)}
            onPress={onSubmit}
          />
        </View>
      </TVFocusGuideView>
    </View>
  );
}

function Key({
  label,
  icon,
  preferredFocus = false,
  disabled,
  onPress,
}: {
  readonly label: string;
  readonly icon?: TvIconName;
  readonly preferredFocus?: boolean;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTvTheme();
  const { focused, scale, focusProps } = useFocusLift(1.06, { preferred: preferredFocus });
  const ink = focused ? FOCUS_INK : theme.text;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled}
      onPress={onPress}
      {...focusProps}
    >
      <Animated.View
        style={[
          styles.key,
          focused ? styles.keyFocused : undefined,
          disabled ? styles.keyDisabled : undefined,
          { transform: [{ scale }] },
        ]}
      >
        {icon === undefined ? (
          <Text style={[styles.digit, { color: ink }]}>{label}</Text>
        ) : (
          <TvIcon name={icon} color={ink} size={44} />
        )}
      </Animated.View>
    </Pressable>
  );
}

function Person({
  tile,
  preferredFocus,
  onPress,
}: {
  readonly tile: SharedPickerTile;
  readonly preferredFocus: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTvTheme();
  const { focused, scale, focusProps } = useFocusLift(1.18, { preferred: preferredFocus });
  const locked = tile.lock.state === "locked";
  const ink = focused ? theme.text : theme.textMuted;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={locked ? `${tile.username}, locked` : tile.username}
      onPress={onPress}
      style={styles.tile}
      {...focusProps}
    >
      <Animated.View style={{ transform: [{ scale }] }}>
        <PersonCube name={tile.username} size={TILE_CUBE} shaded={!focused} />
      </Animated.View>
      <View style={styles.tileName}>
        {locked ? <TvIcon name="lock" color={ink} size={26} /> : null}
        <Text style={[TYPE.row, { color: ink }]} numberOfLines={1}>
          {tile.username}
        </Text>
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  picker: {
    flex: 1,
    justifyContent: "center",
  },
  question: {
    marginLeft: TV_MARGIN_X,
    marginBottom: 24,
  },
  people: {
    paddingHorizontal: TV_MARGIN_X,
    paddingVertical: 40,
    gap: 88,
  },
  tile: {
    width: Math.round(TILE_CUBE * 0.866),
    alignItems: "center",
  },
  tileName: {
    marginTop: 40,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  pickerError: {
    marginLeft: TV_MARGIN_X,
  },
  pickerFooter: {
    position: "absolute",
    left: TV_MARGIN_X - CONTROL_BLEED,
    bottom: 48,
  },
  unlock: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    paddingLeft: 220,
  },
  person: {
    width: 600,
  },
  personName: {
    marginTop: 40,
    marginBottom: 16,
  },
  proof: {
    width: 720,
  },
  actions: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  provers: {
    marginLeft: -CONTROL_BLEED,
    flexDirection: "row",
    flexWrap: "wrap",
  },
  passwordActions: {
    marginTop: 32,
  },
  waiting: {
    gap: 32,
  },
  otherWays: {
    marginTop: 40,
    flexDirection: "row",
    justifyContent: "center",
    gap: 8,
  },
  onlyWays: {
    alignItems: "flex-start",
    gap: 8,
  },
  keypad: {
    alignItems: "center",
  },
  dots: {
    height: 28,
    marginBottom: 40,
    flexDirection: "row",
    gap: 28,
  },
  dot: {
    width: 24,
    height: 24,
    borderRadius: 12,
    borderWidth: 3,
  },
  keyRow: {
    marginBottom: 8,
    flexDirection: "row",
    gap: 40,
  },
  key: {
    width: 112,
    height: 112,
    borderRadius: 56,
    alignItems: "center",
    justifyContent: "center",
  },
  keyFocused: {
    backgroundColor: FOCUS_FILL,
  },
  keyDisabled: {
    opacity: 0.3,
  },
  digit: {
    fontFamily: "InterTight-SemiBold",
    fontSize: 52,
    lineHeight: 60,
  },
});
