/**
 * Playing on another screen: the player's cast menu (Chromecast, AirPlay, and the browser's own
 * device picker, whichever this browser offers) and what the player shows while a TV plays.
 */
import { Popover } from "@base-ui/react/popover";
import { KeyHint } from "@lar-media/ui/components/key-hint";
import type { KeyHintSpec } from "@lar-media/ui/components/key-hint";
import { keepsShortcutsProps, useKeyboardFocusReturn } from "@lar-media/ui/lib/focus-policy";
import { cn } from "@lar-media/ui/lib/utils";
import { AirplayIcon, CastIcon, MaximizeIcon, MonitorSmartphoneIcon } from "lucide-react";
import type { ReactElement, ReactNode } from "react";

/** The Chromecast row: connect, or the device playing and how to stop. */
export interface ChromecastOption {
  /** Chrome is connecting to a device, which the page cannot cancel. */
  readonly connecting: boolean;
  /** Connected and loading the stream on the device; cancelling disconnects. */
  readonly starting: boolean;
  /** The device playing now, or null. */
  readonly deviceName: string | null;
  /** The media service's address is local to this computer, which a Chromecast cannot reach. */
  readonly unreachable: boolean;
  readonly onConnect: () => void;
  readonly onDisconnect: () => void;
}

/** A browser device picker row (AirPlay, Remote Playback). */
export interface PickerOption {
  readonly active: boolean;
  readonly onChoose: () => void;
}

function MenuRow({
  icon,
  label,
  detail,
  onClick,
  disabled = false,
}: {
  readonly icon: ReactNode;
  readonly label: string;
  readonly detail: string;
  readonly onClick: () => void;
  readonly disabled?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="flex shrink-0 cursor-pointer items-center gap-3 rounded-bar p-2 text-left font-sans text-body/label text-text transition-colors hover:bg-text/8 disabled:cursor-default disabled:opacity-(--opacity-disabled) [&_svg]:size-5 [&_svg]:shrink-0"
    >
      {icon}
      <span className="flex min-w-0 grow flex-col gap-0.5">
        <span className="truncate font-semibold">{label}</span>
        <span className="text-caption/caption text-text-muted">{detail}</span>
      </span>
    </button>
  );
}

/** The Chromecast row and, for a local address, why a Chromecast cannot reach it. */
function ChromecastRow({
  chromecast,
  choose,
}: {
  readonly chromecast: ChromecastOption;
  readonly choose: (action: () => void) => () => void;
}) {
  const icon = <CastIcon strokeWidth={1.75} aria-hidden />;

  const row =
    chromecast.deviceName !== null ? (
      <MenuRow
        icon={icon}
        label="Stop casting"
        detail={`Playing on ${chromecast.deviceName}`}
        onClick={choose(chromecast.onDisconnect)}
      />
    ) : chromecast.starting ? (
      <MenuRow
        icon={icon}
        label="Cancel casting"
        detail="Connecting…"
        onClick={choose(chromecast.onDisconnect)}
      />
    ) : (
      <MenuRow
        icon={icon}
        label="Chromecast"
        detail={chromecast.connecting ? "Connecting…" : "Choose a device"}
        disabled={chromecast.connecting}
        onClick={choose(chromecast.onConnect)}
      />
    );

  return (
    <>
      {row}
      {chromecast.unreachable ? (
        <p role="note" className="px-2 pb-1 font-sans text-caption/caption text-warning">
          This server is open at a local address. A Chromecast can't reach it; open Lar Movies at
          its network address to cast.
        </p>
      ) : null}
    </>
  );
}

/**
 * Guest AirPlay keeps the menu open until Safari confirms video playback on another screen.
 *
 * @param container - Where it renders; pass the full-screen element so it stays visible there.
 * @param hint - Optional shortcut tooltip shown on the trigger while the menu is closed.
 */
export function CastMenu({
  trigger,
  open,
  onOpenChange,
  container,
  hint,
  chromecast,
  airplay,
  otherDevices,
}: {
  readonly trigger: ReactElement;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly container?: HTMLElement | null | undefined;
  readonly hint?: KeyHintSpec | undefined;
  readonly chromecast: ChromecastOption | null;
  readonly airplay: (PickerOption & { readonly openPlayer: (() => void) | undefined }) | null;
  readonly otherDevices: PickerOption | null;
}) {
  const choose = (action: () => void) => () => {
    onOpenChange(false);
    action();
  };

  const focusReturn = useKeyboardFocusReturn();
  const popoverTrigger = <Popover.Trigger render={trigger} />;

  return (
    <Popover.Root open={open} onOpenChange={onOpenChange}>
      {hint === undefined ? (
        popoverTrigger
      ) : (
        <KeyHint {...hint} container={container} disabled={open}>
          {popoverTrigger}
        </KeyHint>
      )}
      <Popover.Portal container={container}>
        <Popover.Positioner
          side="bottom"
          align="end"
          sideOffset={12}
          collisionPadding={16}
          className="z-50"
        >
          <Popover.Popup
            {...keepsShortcutsProps}
            {...focusReturn}
            aria-label="Play on"
            className="origin-(--transform-origin) shadow-overlay transition-[opacity,scale] data-ending-style:scale-95 data-ending-style:opacity-0 data-starting-style:scale-95 data-starting-style:opacity-0"
          >
            <div
              data-slot="cast-menu"
              className="flex max-h-(--available-height) w-80 max-w-(--available-width) flex-col overflow-y-auto overscroll-contain gap-0.5 rounded-control border border-hairline bg-surface-raised p-3"
            >
              <span className="px-2 pt-2 pb-2.5 font-sans text-caption/caption font-medium tracking-caps text-text-muted uppercase">
                Play on
              </span>
              {chromecast === null && airplay === null && otherDevices === null ? (
                <div role="status" className="space-y-2 px-2 pb-2 text-label/label text-text">
                  <p>Turn on your TV and connect both devices to the same Wi-Fi.</p>
                  <p className="text-text-muted">
                    For AirPlay, open the link in Safari on an iPhone or iPad. For Chromecast, use
                    Chrome on Android or a computer.
                  </p>
                </div>
              ) : null}
              {chromecast === null ? null : (
                <ChromecastRow chromecast={chromecast} choose={choose} />
              )}
              {airplay === null ? null : (
                <>
                  {airplay.openPlayer === undefined ? null : (
                    <p role="status" className="px-2 pb-1 text-label/label text-text-muted">
                      Video is on this device
                    </p>
                  )}
                  <MenuRow
                    icon={<AirplayIcon strokeWidth={1.75} aria-hidden />}
                    label="AirPlay"
                    detail={airplay.active ? "Playing on AirPlay" : "Choose a TV"}
                    onClick={
                      airplay.openPlayer === undefined ? choose(airplay.onChoose) : airplay.onChoose
                    }
                  />
                  {airplay.openPlayer === undefined ? null : (
                    <MenuRow
                      icon={<MaximizeIcon strokeWidth={1.75} aria-hidden />}
                      label="Open Safari player"
                      detail="Only getting audio? Choose AirPlay in the full-screen video."
                      onClick={choose(airplay.openPlayer)}
                    />
                  )}
                </>
              )}
              {otherDevices === null ? null : (
                <MenuRow
                  icon={<MonitorSmartphoneIcon strokeWidth={1.75} aria-hidden />}
                  label="Other devices"
                  detail={otherDevices.active ? "Playing on another device" : "Choose a device"}
                  onClick={choose(otherDevices.onChoose)}
                />
              )}
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

/** Over the video while a TV plays: which device, centered on the dimmed frame. */
export function CastingState({
  deviceName,
  className,
}: {
  readonly deviceName: string;
  readonly className?: string;
}) {
  return (
    <output
      data-testid="casting-state"
      className={cn(
        "on-media pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-3 bg-dark-bg/70 font-sans",
        className,
      )}
    >
      <CastIcon className="size-10 text-text" strokeWidth={1.5} aria-hidden />
      <span className="text-lead/body font-semibold text-text">Playing on {deviceName}</span>
    </output>
  );
}
