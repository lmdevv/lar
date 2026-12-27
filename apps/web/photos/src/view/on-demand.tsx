import { toastFailure } from "@lar-media/ui/lib/failure";
import { guardRouteImport } from "@lar-media/ui/lib/stale-build";
import { useEffect, useEffectEvent, useState } from "react";
import type { ComponentType } from "react";

/** What every dialog or menu that loads on demand is told. */
interface Opened {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}

/**
 * A dialog whose code loads when it is opened for the first time, so no screen waits for it. When
 * the code doesn't load it says so and is closed again, for another try.
 *
 * @param Early - What stands in its place until then, for one that shows something while it is
 *   closed. Its code loads as soon as that is on the screen.
 */
export const onDemand = <Props extends Opened>(
  load: () => Promise<ComponentType<Props>>,
  Early: ComponentType<Props> | null = null,
): ComponentType<Props> => {
  const fetchDialog = guardRouteImport(load);
  let loaded: ComponentType<Props> | null = null;

  return function OnDemand(props: Props) {
    const [Dialog, setDialog] = useState(() => loaded);
    const isNeeded = Dialog === null && (props.open || Early !== null);

    const giveUp = useEffectEvent((cause: unknown) => {
      if (!props.open) return;

      toastFailure(cause);
      props.onOpenChange(false);
    });

    useEffect(() => {
      if (!isNeeded) return undefined;

      let left = false;

      const fetch = async (): Promise<void> => {
        try {
          loaded = await fetchDialog();

          const found = loaded;

          if (!left) setDialog(() => found);
        } catch (cause) {
          if (!left) giveUp(cause);
        }
      };

      void fetch();

      return () => {
        left = true;
      };
      // One that opens after its code didn't load tries again.
    }, [isNeeded, props.open]);

    if (Dialog !== null) return <Dialog {...props} />;

    return Early === null ? null : <Early {...props} />;
  };
};
